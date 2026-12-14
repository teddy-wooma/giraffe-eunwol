# 은월마을 매입가 API 명세서

모드에서 직업 상점 매입가를 조회할 수 있는 읽기 전용 HTTP API입니다.

```text
Base URL : https://eunwol.duckdns.org
Version  : 1.0
인증      : 없음 (공개 읽기 전용)
```

> 모드는 이 API를 주기적으로 **폴링(polling)** 해서 사용합니다.  
> 서버에서 모드로 직접 푸시하는 방식은 아닙니다.

---

## 1. 전체 매입가 조회

```http
GET /v1/purchase-prices
```

### 요청

```bash
curl https://eunwol.duckdns.org/v1/purchase-prices
```

우선 취급 품목만 조회:

```http
GET /v1/purchase-prices?priority=1
```

### 응답

```json
{
  "ok": true,
  "source": "https://giraffemc.com/wiki/economy/shop",
  "updatedAt": "2026-12-13T11:55:35.846Z",
  "job": "all",
  "jobs": [
    {
      "id": "farmer",
      "name": "농부",
      "purchaseOnly": "rare",
      "items": [
        {
          "name": "옥수수",
          "image": "https://eunwol.duckdns.org/purchase-prices/farmer/crop_corn.png",
          "note": null,
          "priority": true,
          "priorityUpdatedAt": "2026-12-15T04:30:00.000Z",
          "prices": [
            {
              "label": "희귀",
              "value": "15 쿠키",
              "amount": 15,
              "currency": "쿠키",
              "updatedAt": null
            }
          ]
        }
      ]
    }
  ],
  "counts": {
    "jobs": 4,
    "items": 48
  }
}
```

---

## 2. 직업별 조회

### 경로 방식

```http
GET /v1/purchase-prices/farmer
```

### 쿼리 방식

```http
GET /v1/purchase-prices?job=farmer
```

가능한 값:

```text
all
farmer
fisher
miner
carpenter
```

---

## 3. 응답 필드

### 최상위

| 필드 | 타입 | 설명 |
|---|---|---|
| `ok` | boolean | 성공 여부 |
| `source` | string | 가격 원본 위키 |
| `updatedAt` | string \| null | 가장 최근 가격 수정 시각 (ISO 8601, UTC) |
| `job` | string | 요청한 직업 범위 |
| `jobs` | array | 직업 목록 |
| `counts.jobs` | number | 직업 수 |
| `counts.items` | number | 전체 품목 수 |

### 직업

| 필드 | 타입 | 설명 |
|---|---|---|
| `id` | string | `farmer`, `fisher`, `miner`, `carpenter` |
| `name` | string | 한글 직업명 |
| `purchaseOnly` | string \| null | `rare`면 희귀 등급만 매입 |
| `items` | array | 품목 목록 |

### 품목

| 필드 | 타입 | 설명 |
|---|---|---|
| `name` | string | 아이템 이름 |
| `image` | string \| null | 아이콘 PNG 절대 URL |
| `note` | string \| null | 비고. 예: `등급이 없는 품목` |
| `priority` | boolean | 우선 취급 품목 여부 |
| `priorityUpdatedAt` | string \| null | 우선 취급 지정 시각 |
| `prices` | array | 실제 매입 등급/가격 |

### 가격

| 필드 | 타입 | 설명 |
|---|---|---|
| `label` | string | 등급명 |
| `value` | string | 표시용 가격. 예: `15 쿠키` |
| `amount` | number \| null | 숫자 가격. 예: `15` |
| `currency` | string | `쿠키` |
| `updatedAt` | string \| null | 해당 가격 수정 시각 |

---

## 4. 직업별 가격 규칙

### 농부

```text
농작물은 희귀 등급만 매입
purchaseOnly = "rare"
prices = [ "희귀" ]만 반환
```

### 어부

```text
물고기는 희귀 등급만 매입
purchaseOnly = "rare"
prices = [ "희귀" ]만 반환
```

### 광부

```text
순수한 / 연금된 / 강화된
등급이 없는 품목은 "등급 없음"
```

### 목수

```text
심재는 희귀 등급만 매입
purchaseOnly = "rare"
prices = [ "희귀" ]만 반환
```

### 우선 취급 품목

대시보드 `매입가` 탭에서 각 아이템의 체크박스로 지정합니다.

```text
체크됨 → priority = true
해제됨 → priority = false
```

우선 취급 품목만 조회:

```http
GET /v1/purchase-prices?priority=1
```

> `priority=true`인 품목은 각 직업의 `items` 배열에서 항상 먼저 반환됩니다.

이 필드는 **읽기 전용**이며, 변경은 대시보드에서만 가능합니다.

---

## 5. 모드 연동 예시 (Java)

```java
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class PurchasePriceApi {
    private static final String URL =
        "https://eunwol.duckdns.org/v1/purchase-prices";

    public static String fetchAll() throws Exception {
        HttpClient client = HttpClient.newHttpClient();
        HttpRequest request = HttpRequest.newBuilder()
            .uri(URI.create(URL))
            .header("Accept", "application/json")
            .GET()
            .build();

        HttpResponse<String> response =
            client.send(request, HttpResponse.BodyHandlers.ofString());

        if (response.statusCode() != 200) {
            throw new IllegalStateException(
                "purchase prices HTTP " + response.statusCode()
            );
        }
        return response.body();
    }
}
```

권장 폴링 주기:

```text
60초 ~ 300초
```

`updatedAt` 값을 이전 응답과 비교해서 바뀐 경우에만 UI를 갱신하면 됩니다.

---

## 6. 오류

### 잘못된 직업

```http
GET /v1/purchase-prices?job=unknown
```

```json
{
  "error": {
    "code": "BAD_JOB",
    "message": "job must be all, farmer, fisher, miner, or carpenter"
  }
}
```

HTTP 상태:

```text
400 Bad Request
```

---

## 7. 참고

```text
- 인증 없이 조회 가능
- 읽기 전용
- 가격 수정은 대시보드에서만 가능
- 아이콘은 대시보드에 저장된 PNG를 절대 URL로 제공
- 응답은 Cache-Control: no-store
```
