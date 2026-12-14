# 은월계산모드 백엔드 API 명세서

모드가 직업 정보를 조회하고 계산 결과를 요청하는 HTTP API입니다.

```text
Base URL : https://<백엔드 주소>
Version  : 1.0
인증      : 없음 (사설 백엔드)
형식      : UTF-8 JSON
```

> 모드는 이 API를 **폴링(polling)** 해서 사용합니다. 서버 → 모드 푸시는 없습니다.
> OpenAPI 명세: `eunwol-backend-api.openapi.yaml`

---

## 0. 모드 호출 규칙

| 항목 | 값 |
|---|---|
| 프로필 조회 | 10초마다 |
| 계산 요청 | 인벤 화면 열림 + 직업이 요리사/연금술사 + 5초 경과 또는 인벤 변화 |
| 타임아웃 | 프로필 3초 · 계산 4초 |
| 재시도 | 실패 시 1회 |
| 오류 | **HTTP 4xx/5xx** 로 응답 (`ok:false` 본문만으로는 모드가 감지하지 않음) |

---

## 1. 플레이어 직업 정보 조회

```http
GET /api/v1/player/profile?uuid={uuid}&name={닉네임}
```

### 요청

```bash
curl "https://<백엔드>/api/v1/player/profile?uuid=03968579-23de-4c91-961a-caf98a73df5c&name=minhyeon00"
```

| 파라미터 | 필수 | 설명 |
|---|---|---|
| `uuid` | ✅ | 플레이어 UUID |
| `name` | | 닉네임 (없어도 됨) |

### 응답

```json
{
  "ok": true,
  "job": "요리사",
  "masteryLevel": 25,
  "tier": 2,
  "updatedAt": "2026-12-15T01:00:00Z"
}
```

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `ok` | boolean | ✅ | 성공 여부 |
| `job` | string | ✅ | **직업** (`요리사` / `연금술사` / 그 외) |
| `masteryLevel` | integer 0~60 | ✅ | **직업 레벨** |
| `tier` | integer 0~4 | ✅ | **직업 차수** |
| `updatedAt` | string \| null | | 정보 갱신 시각 (ISO 8601) |

> 모드는 `job` 이 `요리사`/`연금술사` 가 아니면 패널을 표시하지 않습니다.

---

## 2. 순이익 상위 5개 계산

```http
POST /api/v1/calc/rank
Content-Type: application/json; charset=utf-8
```

### 요청

```json
{
  "uuid": "03968579-23de-4c91-961a-caf98a73df5c",
  "player": "minhyeon00",
  "job": "요리사",
  "masteryLevel": 25,
  "jobTier": 2,
  "toolEnhanceStage": 17,
  "inventory": [
    { "name": "송어", "grade": "희귀", "count": 12, "description": "...", "itemId": "nexo:..." }
  ]
}
```

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `job` | string | ✅ | 요리사 / 연금술사 |
| `masteryLevel` | integer 0~60 | ✅ | 직업 레벨 |
| `jobTier` | integer 0~4 | | 직업 차수 |
| `toolEnhanceStage` | integer 0~20 | | **모드가 인벤토리 도구 lore(`강화 +N강`)에서 읽은 강화 수치** |
| `uuid`, `player` | string | | 플레이어 식별 |
| `inventory[]` | array | | `name`, `grade`, `count` 등. **craftable 표시 전용**, 계산에는 불필요 |
| `materialPrices` | object | | 테스트용. 실서버는 무시 권장 |

### 응답

```json
{
  "ok": true,
  "job": "요리사",
  "level": 25,
  "tool": 17,
  "tier": 2,
  "withoutPotion": {
    "items": [
      {
        "rank": 1,
        "product": "키위 소스 구이",
        "profit": 1468.9,
        "cost": 281.3,
        "revenue": 1750.2,
        "quantity": 7.16,
        "minutes": 0.83,
        "hourly": 106013,
        "craftable": false,
        "status": "계산 완료"
      }
    ]
  },
  "withPotion": { "items": [] },
  "pricesUpdatedAt": "2026-12-15 00:00:02",
  "materialUpdatedAt": "2026-12-14T08:21:04.706Z"
}
```

### 최상위

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `ok` | boolean | ✅ | 성공 여부 |
| `job`, `level`, `tool`, `tier` | | ✅ | 패널 헤더 표시 (`Lv.25 · 17강화 · 2차`) |
| `withoutPotion` | object | ✅ | **직업 물약 미사용** 상위 5개 |
| `withPotion` | object | ✅ | **직업 물약 사용** 상위 5개 |
| `pricesUpdatedAt` | string \| null | | 완성품 판매가 갱신 시각 (표시용) |
| `materialUpdatedAt` | string \| null | | 재료 구매가 갱신 시각 (표시용) |
| `pricesFetchedAt` | string \| null | | 백엔드가 판매가를 가져온 시각 |

### `items[]`

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `product` | string | ✅ | 품목 이름 |
| `profit` | number | ✅ | **순이익** |
| `rank` | integer | | 순위 (없으면 배열 순서) |
| `cost` | number | | 원가 |
| `revenue` | number | | 기대 매출 |
| `quantity` | number | | **1회 기대 생산량** — 개당/세트/셜커 표시에 필요 |
| `minutes` | number | | 1회 제작 시간(분) |
| `hourly` | number | | 시간당 순이익 |
| `craftable` | boolean | | 인벤에 재료가 충분한지 |
| `status` | string | | `계산 완료` 등 |

> `quantity` 가 없으면 상세표(F10)의 개당/세트/셜커 칸이 `-` 로 표시됩니다.

---

## 3. 보조 엔드포인트 (선택)

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/v1/health` | 상태 (`ok`, `status`, `backend`, `uptime`) |
| GET | `/api/v1/prices` | 계산에 쓰는 시세 (운영/디버그용, 모드는 미사용) |

---

## 4. 데이터 소스 (백엔드 내부)

### 4-1. 재료 구매가 — `purchase-prices-api.md` 적용

```http
GET https://eunwol.duckdns.org/v1/purchase-prices
```

- **폴링 주기: 60초**
- 응답 구조는 별도 첨부한 `purchase-prices-api.md` / `purchase-prices-api.openapi.yaml` 을 따릅니다.

| 매입가 API 필드 | 백엔드에서 사용 |
|---|---|
| `jobs[].items[].name` | 재료 이름 |
| `jobs[].items[].prices[].label` | 등급 (`희귀`, `강화된`, `연금된`, `순수한`, `일반`, `고급`) |
| `jobs[].items[].prices[].amount` | 재료 단가 (쿠키) |
| `updatedAt` | `materialUpdatedAt` 로 표시 |

- `label: "등급 없음"` 은 무시
- `amount` 가 `null` 이면 `value`("15 쿠키")에서 파싱하거나 건너뜀
- 실패 시 마지막 성공 데이터 유지

### 4-2. 완성품 판매가 — 이 API 계약에는 포함하지 않음

백엔드가 자체 수집하는 내부 데이터입니다. (`https://giraffemc.com/prices.json`, 300초)

---

## 5. 오류

```json
{ "ok": false, "error": "직업이 요리사 또는 연금술사여야 합니다." }
```

| HTTP | 의미 |
|---|---|
| 400 | 잘못된 요청 (직업 오류 등) |
| 404 | 플레이어 정보 없음 |
| 500 | 계산 오류 |

> 모드는 HTTP 2xx 를 성공으로 판단합니다. 오류는 반드시 4xx/5xx 상태코드로 내려주세요.

---

## 6. 참고

- 인증 없음 (사설 백엔드)
- 모드의 도구 강화는 **모드가 인벤토리에서 직접 읽어** `toolEnhanceStage` 로 보냄
- 모드는 `job`, `masteryLevel`, `tier` 를 이 API의 프로필 응답에서 받아 표시·계산에 사용
- 재료 구매가·완성품 판매가·시세 갱신은 백엔드 책임
