# 은월마을 거래 미션 API 명세서

마을거래지원모드가 거래 요청을 조회·등록하고 수락·취소·완료 상태를 변경하는 HTTP JSON API입니다.

```text
Base URL : https://eunwol.duckdns.org
Version  : 1.0.0
인증     : 공개 미션 API는 UUID와 닉네임 전달, 관리자 API는 Bearer 토큰
```

> 이 문서는 모드에 맞춘 백엔드 구현 계약입니다. 운영 서버에 구현·배포되어 있습니다.
> 모드는 미션을 기본 10초마다 조회합니다. 서버 푸시는 사용하지 않습니다.
> OpenAPI 3.1 명세는 [trade-missions-api.openapi.yaml](trade-missions-api.openapi.yaml)을 참고하세요.

---

## 1. 활성 미션 조회

```http
GET /api/v1/trade/missions
```

```bash
curl https://eunwol.duckdns.org/api/v1/trade/missions
```

특정 카테고리만 조회하려면 URL 인코딩된 `category` 쿼리를 사용합니다.

```bash
curl --get https://eunwol.duckdns.org/api/v1/trade/missions --data-urlencode 'category=농부재료'
```

모드는 기본적으로 전체 목록을 받아 직업별로 필터링합니다. 공개 목록에는 OPEN과 ACCEPTED만 포함하고 완료된 항목은 제외합니다.

### 응답 200

```json
{
  "ok": true,
  "missions": [
    {
      "id": "m_20261215_0001",
      "category": "농부재료",
      "item": "키위",
      "grade": "금별",
      "price": 15,
      "count": 64,
      "unit": "개",
      "status": "OPEN",
      "acceptedBy": null,
      "acceptedAt": null,
      "completedBy": null,
      "completedAt": null,
      "createdAt": "2026-12-15T05:00:00Z",
      "updatedAt": "2026-12-15T05:00:00Z"
    }
  ],
  "updatedAt": "2026-12-15T05:00:00Z"
}
```

목록이 비어 있으면 `missions: []`를 반환합니다.

---

## 2. 요청 등록

```http
POST /api/v1/trade/missions
Content-Type: application/json
```

요리사와 연금술사가 인게임 명령으로 요청을 올릴 때 호출합니다. 아래 예시는 요청을 실제로 생성하므로 테스트 환경에서 사용하세요.

```json
{
  "uuid": "03968579-23de-4c91-961a-caf98a73df5c",
  "name": "minhyeon00",
  "unit": "세트",
  "item": "키위",
  "grade": "금별",
  "count": 1
}
```

### 응답 201

```json
{
  "ok": true,
  "mission": {
    "id": "m_20261215_0002",
    "category": "농부재료",
    "item": "키위",
    "grade": "금별",
    "price": 1485,
    "count": 1,
    "unit": "세트",
    "status": "OPEN",
    "acceptedBy": null,
    "acceptedAt": null,
    "completedBy": null,
    "completedAt": null,
    "createdAt": "2026-12-15T05:05:00Z",
    "updatedAt": "2026-12-15T05:05:00Z"
  }
}
```

서버가 플레이어 직업을 검증하고 구매가 데이터에서 품목과 등급을 찾아 카테고리와 단위 가격을 계산합니다. 요청 본문에는 가격과 카테고리를 넣지 않습니다.

---

## 3. 미션 수락

```http
POST /api/v1/trade/missions/{id}/accept
Content-Type: application/json
```

```json
{"uuid":"03968579-23de-4c91-961a-caf98a73df5c","name":"minhyeon00"}
```

200 응답은 `{"ok":true,"mission":{...}}` 형태이며 변경된 전체 미션을 반환합니다. OPEN을 ACCEPTED로 변경하고 `acceptedBy`, `acceptedAt`을 기록합니다.

같은 플레이어의 재요청은 200으로 처리합니다. 다른 플레이어가 이미 수락했거나 완료된 경우 409를 반환합니다. 직업이 맞지 않으면 403입니다.

---

## 4. 수락 취소

```http
POST /api/v1/trade/missions/{id}/cancel
Content-Type: application/json
```

요청 본문은 3장의 플레이어 식별 정보와 같습니다.

200 응답은 `{"ok":true,"mission":{...}}` 형태입니다. 현재 수락자만 취소할 수 있습니다. 상태를 OPEN으로 되돌리고 수락자와 수락 시각을 null로 변경합니다. 이미 OPEN이면 200, 다른 수락자는 403, 완료 상태는 409입니다.

---

## 5. 거래 완료

```http
POST /api/v1/trade/missions/{id}/complete
Content-Type: application/json
```

요청 본문은 3장의 플레이어 식별 정보와 같습니다.

200 응답은 `{"ok":true,"mission":{...}}` 형태입니다. 담당 요리사 또는 연금술사가 OPEN이나 ACCEPTED를 COMPLETED로 변경할 수 있습니다. `completedBy`, `completedAt`을 기록하고 기존 수락 이력은 유지합니다.

완료된 미션은 공개 조회에서 제외합니다. 다른 클라이언트에는 다음 조회 때 반영됩니다. 이미 완료됐으면 409, 담당 직업이 아니면 403입니다.

---

## 6. 데이터 필드

### 미션

| 필드 | 타입 | 설명 |
|---|---|---|
| `id` | string | 서버가 생성한 고유 ID |
| `category` | string | 농부재료, 어부재료, 목수재료, 광부재료 |
| `item` | string | 구매가 API의 품목 표시 이름 |
| `grade` | string | 금별, 등급없음, 강화, 연금, 순수한 |
| `price` | integer | 1단위당 쿠키 가격, 0 이상 |
| `count` | integer | 단위 수량, 1 이상 |
| `unit` | string | 개, 세트, 셜커 |
| `status` | string | OPEN, ACCEPTED, COMPLETED |
| `acceptedBy` | object \| null | 수락자 uuid와 name |
| `acceptedAt` | string \| null | 수락 시각 |
| `completedBy` | object \| null | 완료자 uuid와 name |
| `completedAt` | string \| null | 완료 시각 |
| `createdAt` | string | 등록 시각 |
| `updatedAt` | string | 최종 변경 시각 |

시각은 ISO 8601 UTC를 권장합니다. 세트는 99개, 셜커는 27세트인 2,673개입니다. 총액은 price × count입니다.

### 플레이어

| 필드 | 타입 | 설명 |
|---|---|---|
| `uuid` | string | 플레이어 UUID |
| `name` | string | 플레이어 닉네임 |

### 상태별 동작

| 상태 | 의미 | 공개 목록 |
|---|---|---|
| OPEN | 수락 전 | 포함 |
| ACCEPTED | 한 명이 수락 | 포함 |
| COMPLETED | 거래 완료 | 제외 |

---

## 7. 직업별 권한과 등급

| 카테고리 | 수락 직업 | 등록·완료 담당 | 등급 |
|---|---|---|---|
| 농부재료 | 농부 | 요리사 | 금별 |
| 어부재료 | 어부 | 요리사 | 금별 |
| 목수재료 | 목수 | 연금술사 | 금별 |
| 광부재료 | 광부 | 연금술사 | 등급없음, 강화, 연금, 순수한 |

광부 품목의 허용 등급은 구매가 자료를 기준으로 확인합니다. 예를 들어 다이아몬드는 강화·연금·순수한, 네더라이트 주괴는 등급없음을 사용합니다.

서버는 매 변경 요청에서 신뢰할 수 있는 직업 데이터를 확인해야 합니다. UUID와 닉네임만으로는 본인 인증이 되지 않습니다. 공개 운영 환경에서는 별도 인증 수단을 설계하세요.

동시 수락은 트랜잭션 또는 조건부 갱신으로 한 명만 성공하게 합니다. 나머지는 409를 반환합니다.

---

## 8. 관리자 API

관리자 API는 모드에서 호출하지 않습니다. 모든 요청에 다음 헤더가 필요합니다.

```http
Authorization: Bearer <ADMIN_API_TOKEN>
```

| 메서드 | 경로 | 용도 |
|---|---|---|
| GET | `/api/v1/admin/trade/missions` | 모든 상태 조회, status와 category 필터 |
| GET | `/api/v1/admin/trade/missions/{id}` | 단건 조회 |
| POST | `/api/v1/admin/trade/missions` | 등록 |
| PATCH | `/api/v1/admin/trade/missions/{id}` | 정의 필드 수정 |
| DELETE | `/api/v1/admin/trade/missions/{id}` | 이력 포함 삭제 |

관리자 등록 본문 예시

```json
{"category":"농부재료","item":"키위","grade":"금별","price":15,"count":64,"unit":"개"}
```

등록은 201, 조회·수정·삭제는 200입니다. PATCH는 category, item, grade, price, count, unit만 변경합니다. 완료된 미션 수정은 409입니다. 삭제 응답은 `{"ok":true,"deletedId":"m_20261215_0001"}`입니다.

---

## 9. 모드 연동 예시

```text
/은월거래 세트 키위 1
/은월거래 셜커 다이아몬드 순수한 1
```

접속·자동 갱신·새로고침 버튼은 활성 목록 GET을 호출합니다. 등록·수락·취소·완료 성공 후에도 목록을 재조회합니다. 다른 사람의 수락은 다음 조회에서 이름과 채팅 알림으로 반영됩니다. 수락 채팅은 관련 요리사와 연금술사에게 표시됩니다.

품목 자동완성과 가격 표시에는 기존 `GET /v1/purchase-prices`를 사용합니다. 직업 보조 조회는 `GET /api/v1/player/profile?uuid={uuid}&name={name}`을 사용합니다. 두 API의 전체 명세는 별도로 관리합니다.

---

## 10. 오류

권장 응답 예시

```json
{"ok":false,"error":"이미 다른 플레이어가 수락했습니다.","code":"MISSION_ALREADY_ACCEPTED"}
```

서버 공통 오류 형식의 `{"error":{"code":"NOT_FOUND","message":"..."}}`도 OpenAPI에 정의합니다. 모드는 HTTP 비 2xx를 실패로 처리합니다.

| HTTP | 의미 |
|---|---|
| 400 | 잘못된 본문, 품목·등급·단위·수량 |
| 401 | 관리자 토큰 없음 또는 불일치 |
| 403 | 직업 또는 수락자 권한 불일치 |
| 404 | 미션 ID 없음 또는 경로 없음 |
| 409 | 이미 수락·완료된 상태 등 충돌 |
| 500 | 서버 내부 오류 |

운영 서버에 경로가 없으면 빈 목록 대신 404가 발생할 수 있습니다. 배포 후 GET 200과 테스트 환경의 등록·수락·취소·완료를 확인하세요.
