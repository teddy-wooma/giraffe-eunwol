# 은월 거래지원모드 0.4.2 양방향 동기화 API

이 문서는 루나님 백엔드에 적용할 계약입니다. 서버 구현·배포는 별도로 필요합니다.
OpenAPI 3.1 문서는 `trade-sync-0.4.2.openapi.json`입니다.

## 데이터 구분

| 출처 | 입력 | 표시 |
|---|---|---|
| 구매가 API `jobs[].items[].priority` | 구매가 서비스 | 농작물·물고기·목수·광부 가격표 상단에 노란색 |
| 명령 의뢰 `source=COMMAND` | 요리사·연금술사 명령어 | 요청 목록 |

구매가 우선품목은 요청을 자동 생성하지 않습니다. 동기화 응답에서 COMMAND가 아닌 의뢰는 클라이언트가 제외합니다. 기존 의뢰는 출처가 확인된 경우에만 COMMAND로 이관하세요.

## 통신 흐름

1. 클라이언트는 기존 구매가 API를 조회해 우선품목을 가격표에만 반영합니다.
2. 명령어 등록, 수락, 수락 취소, 중도포기, 거래 완료는 각각 POST로 전송합니다.
3. 서버는 인증된 사용자와 직업을 확인하고 상태 변경 및 이벤트 이력을 한 트랜잭션에 저장합니다.
4. 서버는 60초마다 활성 수락의 경과 분과 의뢰 상태를 계산합니다. 표시 데이터가 달라지면 revision을 변경합니다.
5. 클라이언트는 접속 시와 매 60초에 GET sync를 호출합니다. 서버는 변경이 있으면 전체 명령 의뢰 스냅샷을, 없으면 changed=false를 반환합니다.
6. 성공한 사용자 동작 직후에는 revision 없이 다시 조회합니다. 화면은 서버 스냅샷을 기준으로 갱신합니다. 수동 새로고침도 가능합니다.

HTTP 조건부 동기화 방식입니다. WebSocket이나 서버의 임의 접속을 사용하지 않습니다. 다른 사람의 변경은 다음 조회 때 반영됩니다. 네트워크 오류 때는 마지막 정상 화면을 유지합니다.

## 경로

기준 주소는 `https://eunwol.duckdns.org`, M은 `/api/v1/trade/missions`입니다.

| 메서드 | 경로 | 용도 |
|---|---|---|
| GET | M/sync?revision=... | 변경 확인 및 스냅샷 |
| POST | M | 일반 명령 의뢰 등록 |
| POST | M/period | 기간제 명령 의뢰 등록 |
| POST | M/{id}/accept | 수락, 기간제는 count 추가 |
| POST | M/{id}/cancel | 일반 수락 취소 |
| POST | M/{id}/abandon | 일반 중도포기, completedCount 추가 |
| POST | M/{id}/complete | 일반 거래 완료 |
| POST | M/{id}/allocations/{allocationId}/cancel | 기간제 본인 배정 취소 |
| POST | M/{id}/allocations/{allocationId}/abandon | 기간제 본인 배정 포기 |
| POST | M/{id}/allocations/{allocationId}/complete | 기간제 배정 완료 |

등록 예시

```json
{"uuid":"03968579-23de-4c91-961a-caf98a73df5c","name":"player1","source":"COMMAND","unit":"개","item":"옥수수","grade":"금별","count":500}
```

기간제 등록은 `durationMinutes`를 추가합니다. 세트는 99개, 셜커는 99×27=2,673개로 클라이언트가 개 단위로 변환합니다. 서버는 개 단위 수량과 가격을 검증합니다. 가격·카테고리는 서버가 직업과 품목을 검증해 결정합니다.

수락·취소·완료 본문은 uuid와 name입니다. 기간제 수락에는 count, 중도포기에는 completedCount를 추가합니다. 성공 응답은 `{"ok":true,"mission":{...}}`입니다. 목록 표시는 이후 sync 응답으로 확정합니다.

## 동기화 응답

최초 조회에는 revision을 생략합니다. 이후 받은 revision을 전달합니다.

```json
{"ok":true,"changed":false,"revision":"r104"}
```

```json
{
  "ok":true,"changed":true,"revision":"r105","serverNow":"2026-12-18T05:10:00Z",
  "missions":[{
    "id":"m1","source":"COMMAND","type":"STANDARD","category":"농부재료",
    "item":"옥수수","grade":"금별","price":15,"count":500,"unit":"개",
    "status":"ACCEPTED","acceptedBy":{"uuid":"03968579-23de-4c91-961a-caf98a73df5c","name":"player1"},
    "acceptedAt":"2026-12-18T05:03:00Z","elapsedMinutes":7,
    "createdAt":"2026-12-18T05:00:00Z","updatedAt":"2026-12-18T05:03:00Z"
  }]
}
```

elapsedMinutes는 서버 UTC 시각에서 acceptedAt을 뺀 완전한 분입니다. 기간제는 각 allocations에 id, actor, count, acceptedAt, elapsedMinutes를 반환합니다. 경과 분만 변경되어도 revision을 갱신합니다. 빈 목록도 changed=true와 빈 missions 배열로 전송합니다. 변경이 없을 때는 missions를 생략합니다.

## 서버 상태와 이력

- 이벤트별로 인증 주체, 의뢰 ID, 배정 ID, 동작, 서버 시각, 완료 수량을 저장합니다. 포기자와 수락자는 이력에서 확인합니다.
- 일반 의뢰는 같은 품목명의 활성 수락을 하나만 허용합니다. 취소는 OPEN으로 되돌립니다. 중도포기는 완료분을 기록하고 잔량을 OPEN으로 되돌립니다.
- 기간제는 여러 사용자가 수량을 배정받습니다. 포기자의 배정만 제거하고 완료분을 누계에 더하며 나머지를 가용량에 반환합니다. 다른 배정과 의뢰 ID는 유지합니다.
- 기간제 총량 = 가용량 + 완료 누계 + 활성 배정량 합입니다. 만료 이후 새 배정은 금지합니다.
- DB 잠금 또는 조건부 갱신으로 동시 수락과 중복 처리를 방지합니다. POST의 Idempotency-Key와 인증 주체를 함께 저장해 같은 키의 재전송은 같은 결과를 반환하세요.
- 요청이 타임아웃되면 처리 여부가 불명확합니다. 클라이언트는 자동 재전송 없이 sync로 확인합니다. 새로 누르면 새 키가 발급됩니다.

## 인증과 오류

클라이언트는 환경 변수 EUNWOL_TRADE_TOKEN이 있으면 Bearer 토큰을 전달합니다. 운영 서버는 토큰 주체와 본문 UUID를 대조하고 실제 서버 직업 권한을 검사해야 합니다. 토큰 발급 체계는 별도 구현이 필요합니다.

400 입력 오류, 401 인증 실패, 403 권한 부족, 404 경로·의뢰 없음, 409 상태·수량 충돌, 429 요청 제한을 사용합니다. 오류 본문은 `{"ok":false,"error":{"code":"CONFLICT","message":"..."}}` 형식입니다.

## 배포

서버에 sync, source, elapsedMinutes, revision, 이벤트 이력 및 멱등성 처리를 먼저 배포해야 합니다. 0.3.x 목록 API만으로 0.4.2 동기화가 작동하지 않습니다. 운영 서버와의 실제 연동은 별도 확인이 필요합니다.

## 0.4.2 직업 진단 필드

수락·취소·완료·중도포기 POST 본문에 선택 필드 clientJob과 jobSource가 추가됩니다. 표시 직업과 그 출처를 진단하기 위한 값입니다. 서버는 이 값을 권한 근거로 신뢰하지 않습니다.

| 의뢰 category | 수락 가능한 서버 직업 | 완료 담당 |
|---|---|---|
| 농부재료 | 농부 | 요리사 |
| 어부재료 | 어부 | 요리사 |
| 목수재료 | 목수 | 연금술사 |
| 광부재료 | 광부 | 연금술사 |

서버는 인증 토큰 주체의 실제 직업을 위 표와 대조해야 합니다. /은월직업은 클라이언트 표시 설정이며 서버 직업을 변경하지 않습니다. 테스트 계정의 실제 직업과 UUID가 서버에 올바르게 등록됐는지 확인하세요. GET /api/v1/player/profile?uuid=...&name=... 응답의 job은 진단 화면에 표시할 직업입니다. 인증된 주체의 프로필 조회 권한도 서버에서 검증해야 합니다.

0.4.2은 기존 0.4.0 경로를 유지합니다. 서버가 추가 필드를 엄격하게 거부한다면 선택 필드로 허용해 주세요.
## 미수락 의뢰 취소

POST /api/v1/trade/missions/{id}/withdraw

기존 Action 본문과 Idempotency-Key를 사용합니다. 등록자 또는 서버 정책상 권한 있는 담당자를 확인하고 OPEN인 일반 의뢰만 CANCELLED로 변경합니다. 성공 응답은 CANCELLED 상태의 mission을 반환합니다. 수락과 취소가 동시에 발생하면 원자적으로 한 동작만 성공하게 하고 나머지는 409를 반환합니다. 기간제 의뢰 취소는 이 경로에서 허용하지 않습니다.

## 배치 편집

/은월배치 로 편집을 켜고 인벤토리를 엽니다. 패널 내부를 드래그하면 이동하고 오른쪽 아래 모서리를 드래그하면 크기가 바뀝니다. 인벤토리는 이동할 수 있으며 슬롯 크기는 게임 설정을 따릅니다. 편집 끝 표시를 클릭하거나 명령을 다시 실행하면 종료합니다. /은월배치 초기화 로 기본 배치를 복원합니다. 설정은 config/villagetrade.json의 layout에 저장됩니다.