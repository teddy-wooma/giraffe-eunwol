# 은월계산모드 백엔드 API 명세서

모드에서 직업 정보와 순이익 순위를 조회하는 HTTP API입니다.

```text
Base URL : https://eunwol.duckdns.org
Version  : 1.1
인증      : 없음 (공개)
```

> 모드는 이 API를 주기적으로 **폴링(polling)** 해서 사용합니다.
> 서버에서 모드로 직접 푸시하는 방식은 아닙니다.
> OpenAPI 명세: `eunwol-backend-api.openapi.yaml`

---

## 1. 플레이어 직업 정보 조회

```http
GET /api/v1/player/profile?uuid={uuid}&name={닉네임}
```

### 요청

```bash
curl "https://eunwol.duckdns.org/api/v1/player/profile?uuid=03968579-23de-4c91-961a-caf98a73df5c&name=minhyeon00"
```

| 파라미터 | 필수 | 설명 |
|---|---|---|
| `uuid` | ✅ | 플레이어 UUID |
| `name` | | 닉네임 |

### 응답

```json
{
  "ok": true,
  "job": "요리사",
  "masteryLevel": 25,
  "tier": 0,
  "updatedAt": "2026-12-11T08:37:28.536Z",
  "traceId": "req_97e0b59d-bdde-4741-9328-f5e61305d472"
}
```

### 응답 필드

| 필드 | 타입 | 설명 |
|---|---|---|
| `ok` | boolean | 성공 여부 |
| `job` | string | 직업 (`요리사`, `연금술사`, 그 외) |
| `masteryLevel` | number | 직업 레벨 (0~60) |
| `tier` | number | 직업 차수 (0~4). 0이면 모드가 `1 + level/10` 로 추정 |
| `updatedAt` | string | 정보 갱신 시각 (ISO 8601, UTC) |
| `traceId` | string | 요청 추적 ID |

### 오류

```http
GET /api/v1/player/profile
```

```json
{ "ok": false, "error": "uuid가 필요합니다." }
```

HTTP 상태: `400 Bad Request`

```http
GET /api/v1/player/profile?uuid=unknown
```

```json
{ "ok": false, "error": "플레이어를 찾을 수 없습니다." }
```

HTTP 상태: `404 Not Found`

---

## 2. 순이익 순위 계산

```http
POST /api/v1/calc/rank
Content-Type: application/json
```

### 요청

```bash
curl -X POST https://eunwol.duckdns.org/api/v1/calc/rank \
  -H "Content-Type: application/json" \
  -d '{"job":"요리사","masteryLevel":25,"jobTier":2,"toolEnhanceStage":17}'
```

```json
{
  "uuid": "03968579-23de-4c91-961a-caf98a73df5c",
  "player": "minhyeon00",
  "job": "요리사",
  "masteryLevel": 25,
  "jobTier": 2,
  "toolEnhanceStage": 17,
  "inventory": [
    { "name": "송어", "grade": "희귀", "count": 12 }
  ],
  "materialPrices": {
    "레몬": { "희귀": 8 }
  },
  "includeAll": true
}
```

### 요청 필드

| 필드 | 필수 | 설명 |
|---|---|---|
| `job` | ✅ | `요리사` / `연금술사` |
| `masteryLevel` | ✅ | 직업 레벨 (0~60) |
| `jobTier` | | 직업 차수 (0~4) |
| `toolEnhanceStage` | | 모드가 인벤토리 도구 lore(`강화 +N강`)에서 읽은 강화 수치 (0~20) |
| `uuid`, `player` | | 플레이어 식별 |
| `inventory[]` | | `name`, `grade`, `count` — `craftable` 표시용 |
| `materialPrices` | | 재료 구매가 덮어쓰기. `{"재료":{"등급":가격}}` 형식 (모드의 구매 시세 최신화 버튼이 전송) |
| `includeAll` | | `true`이면 `withoutPotionAll`, `withPotionAll`에 전체 계산 결과를 추가로 반환 |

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
        "profit": 606,
        "cost": 168,
        "revenue": 774,
        "quantity": 3,
        "minutes": 0.85,
        "hourly": 42905,
        "craftable": false,
        "status": "계산 완료"
      }
    ]
  },
  "withPotion": { "items": [] },
  "withoutPotionAll": [],
  "withPotionAll": [],
  "pricesUpdatedAt": "2026-12-15 00:00:02",
  "pricesFetchedAt": "2026-12-14T17:04:58.072Z",
  "materialUpdatedAt": null,
  "traceId": "req_8c04f6b0-549b-4d0b-abaa-3294b74a232a"
}
```

### 응답 필드 (최상위)

| 필드 | 타입 | 설명 |
|---|---|---|
| `ok` | boolean | 성공 여부 |
| `job`, `level`, `tool`, `tier` | | 패널 헤더 표시 (`Lv.25 · 17강화 · 2차`) |
| `withoutPotion` | object | **직업 물약 미사용** 순이익 상위 5개 |
| `withPotion` | object | **직업 물약 사용** 상위 5개 |
| `withoutPotionAll` | array | `includeAll: true`일 때만 존재. 물약 미사용 전체 계산 결과 |
| `withPotionAll` | array | `includeAll: true`일 때만 존재. 물약 사용 전체 계산 결과 |
| `pricesUpdatedAt` | string \| null | 완성품 판매가 피드의 갱신 시각 |
| `pricesFetchedAt` | string \| null | 백엔드가 판매가를 가져온 시각 |
| `materialUpdatedAt` | string \| null | 재료 구매가 갱신 시각 (**현재 null**) |
| `traceId` | string | 요청 추적 ID |

### `items[]` 필드

| 필드 | 타입 | 설명 |
|---|---|---|
| `rank` | number | 순위 (`items`는 1~5, `*All`은 1~전체) |
| `product` | string | 품목 이름 |
| `profit` | number \| null | **순이익**. `*All`에서 시세가 없으면 `null` |
| `cost` | number | 원가 |
| `revenue` | number \| null | 기대 매출. 시세가 없으면 `null` |
| `quantity` | number | 1회 기대 생산량 (개당/세트/셜커 계산에 사용) |
| `minutes` | number | 1회 제작 시간(분) |
| `hourly` | number \| null | 시간당 순이익. 시세가 없으면 `null` |
| `craftable` | boolean | 인벤에 재료가 충분한지 (`inventory` 미전송 시 false) |
| `status` | string | `계산 완료` 또는 `시세 없음` |

### `includeAll`

요청에 `"includeAll": true`를 보내면 기존 `withoutPotion.items`, `withPotion.items`는 그대로 두고 다음 두 배열을 추가로 반환합니다.

```json
{
  "withoutPotionAll": [
    { "rank": 1, "product": "...", "profit": 1400, "cost": 196, "revenue": 1596, "quantity": 6, "minutes": 0.75, "hourly": 112701, "craftable": false, "status": "계산 완료" }
  ],
  "withPotionAll": []
}
```

- 두 배열은 각각 전체 품목을 담고, 순이익 내림차순으로 정렬합니다.
- 음수 순이익도 포함합니다.
- 판매 시세가 없는 품목은 `profit: null`, `revenue: null`, `hourly: null`, `status: "시세 없음"`으로 반환하며 배열의 마지막에 둡니다.
- `includeAll`이 없거나 `true`가 아니면 두 배열을 응답에 포함하지 않습니다.

---

## 3. 시세 조회

```http
GET /api/v1/prices
```

### 응답

```json
{
  "ok": true,
  "materials": {
    "레몬": {
      "jobId": "farmer",
      "job": "농부",
      "image": "purchase-prices/farmer/crop_lemon.png",
      "grades": { "일반": 1, "고급": 3, "희귀": 8 }
    }
  },
  "products": {
    "레몬구이": { "일반": 259, "고급": 257, "희귀": 306 }
  },
  "pricesUpdatedAt": "2026-12-15 00:00:02",
  "traceId": "req_..."
}
```

| 필드 | 설명 |
|---|---|
| `materials` | 재료별 구매가. `grades`에 등급별 가격 |
| `products` | 완성품별 판매가. 등급별 가격 |
| `pricesUpdatedAt` | 판매가 피드 갱신 시각 |

> `materials.grades`의 `일반`/`고급`은 매입가 API가 제공하지 않는 품목(작물·물고기)에서
> 임의로 채워진 값입니다. 실제로는 `희귀`를 사용합니다.

---

## 4. 상태 확인

```http
GET /api/v1/health
```

```json
{
  "ok": true,
  "status": "up",
  "backend": "eunwol",
  "uptime": 6337,
  "catalog": 42,
  "traceId": "req_..."
}
```

---

## 5. 오류

### 오류 형식

경로/메서드가 없는 경우:

```json
{
  "error": { "code": "NOT_FOUND", "message": "엔드포인트를 찾을 수 없습니다." },
  "traceId": "req_..."
}
```

처리 중 오류(직업 오류 등):

```json
{ "ok": false, "error": "직업이 요리사 또는 연금술사여야 합니다.", "traceId": "req_..." }
```

HTTP 상태:

```text
400 Bad Request   — 잘못된 요청
404 Not Found     — 없는 경로 / 플레이어 없음
500 Internal      — 계산 오류
```

---

## 6. 시세 새로고침

모드 상세표(F10) 하단의 **`변동 시세 최신화`** 버튼이 호출하는 엔드포인트입니다.

```http
POST /api/v1/prices/refresh
Content-Type: application/json

{"target":"products"}
```

| target | 의미 |
|---|---|
| `products` | 완성품 판매가(변동 시세) 다시 가져오기 |
| `purchase` | 재료 구매가(매입가) 다시 가져오기 |

권장 응답:

```json
{"ok": true, "target": "products", "updatedAt": "2026-12-15 03:00:02"}
```

> **현재 라이브 백엔드에 미구현입니다 (404).**
> 모드의 `변동 시세 최신화` 버튼에서 호출합니다.

### 구매 시세 최신화 버튼 (백엔드 엔드포인트 불필요)

모드 상세표(F10)의 **`구매 시세 최신화`** 버튼은 이 백엔드 엔드포인트를 쓰지 않습니다.

```
[모드] GET https://eunwol.duckdns.org/v1/purchase-prices  (purchase-prices-api.md)
      → {"재료":{"등급":가격}} 로 변환 (47종, "등급 없음"·null 제외)
      → 이후 계산 요청의 materialPrices 로 전송
[백엔드] materialPrices 가 오면 해당 재료 시세로 계산
```

- 별도 백엔드 API 추가 없이 **지금 동작**합니다. (라이브 백엔드에서 반영 확인됨)
- `target: "purchase"` 는 백엔드가 직접 갱신하는 용도로 남겨둔 선택 항목입니다.

---

## 7. 모드 연동 예시 (Java)

```java
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class EunwolApi {
    private static final String BASE = "https://eunwol.duckdns.org";

    public static String profile(String uuid, String name) throws Exception {
        String url = BASE + "/api/v1/player/profile?uuid=" + uuid + "&name=" + name;
        return send(HttpRequest.newBuilder(URI.create(url)).GET().build());
    }

    public static String rank(String json) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(BASE + "/api/v1/calc/rank"))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(json))
            .build();
        return send(request);
    }

    private static String send(HttpRequest request) throws Exception {
        HttpClient client = HttpClient.newHttpClient();
        HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() / 100 != 2) {
            throw new IllegalStateException("HTTP " + response.statusCode() + " " + response.body());
        }
        return response.body();
    }
}
```

모드 폴링 주기:

```text
프로필 : 10초  (인게임 직업 정보가 있으면 생략)
계산   : 5초 (인벤 화면이 열려 있을 때만)
```

---

## 8. 참고

```text
- 인증 없이 조회 가능
- 모드는 결과만 표시하고 계산은 백엔드가 수행
- 재료 구매가 : https://eunwol.duckdns.org/v1/purchase-prices (60초 폴링)
- 완성품 판매가 : 백엔드 내부 데이터
- 응답의 traceId 로 서버 로그를 추적할 수 있음
```
