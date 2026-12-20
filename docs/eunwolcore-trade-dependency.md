# 거래지원모드 eunwolcore 연동 안내

다른 은월 보안모드와 동일하게 `EunwolCore`의 `CoreAuth`를 사용하도록 거래지원모드를 연동하는 방법입니다.

## 1. 목표

거래지원모드가 `/api/v1/trade/...` 요청을 보낼 때마다 **현재 유효한 모드 토큰**을 사용하게 만드는 것이 목표입니다.

```text
게임 시작 → EunwolCore가 토큰 검증/갱신
         → 거래지원모드가 매 요청마다 현재 accessToken 사용
         → 토큰 회전 후에도 계속 성공
```

## 2. 런타임 의존성

`fabric.mod.json`의 `depends`에 추가합니다.

```json
"eunwolcore": ">=1.0.9"
```

현재 배포 중인 코어:

```text
mod id       : eunwolcore
mod version  : 1.0.9+26.2
Java package : com.eunwol.core
```

## 3. 빌드 의존성

현재 코어 JAR은 Maven 저장소에 게시되어 있지 않습니다. 아래 JAR을 `libs/`에 넣습니다.

```text
eunwolcore-core-1.0.9+26.2.jar
```

```gradle
dependencies {
    compileOnly files('libs/eunwolcore-core-1.0.9+26.2.jar')
}
```

런처가 `eunwolcore`를 별도 보안 모드로 주입합니다. 거래지원모드 JAR에 코어를 포함하거나 shade하지 마세요.

## 4. EunwolCore 인증 API

```java
import com.eunwol.core.EunwolCore;
import com.eunwol.core.CoreAuth;
```

### 주요 메서드

| 메서드 | 동작 |
|---|---|
| `EunwolCore.auth()` | `CoreAuth` 초기화. 처음 호출 시 토큰 검증 시작 |
| `auth.isValid()` | 현재 상태가 `VALID`인지 확인. 최초 호출 시 검증을 최대 5초 대기할 수 있음 |
| `auth.accessToken()` | 현재 access token. `TERMINAL`이면 `null` |
| `auth.refreshToken()` | 현재 refresh token. `TERMINAL`이면 `null` |
| `auth.rejectAccessToken(reason)` | 401 등으로 토큰이 거부됐을 때 `RETRY` 상태로 전환 |
| `auth.addListener(Consumer<Boolean>)` | 상태가 VALID/비VALID로 바뀔 때 콜백. 등록 즉시 현재 상태도 전달 |
| `auth.isTerminal()` | 복구 불가능한 TERMINAL 상태인지 확인 |

### 상태별 동작

```text
STARTING : 초기 verify 진행 중. isValid() == false
VALID    : 사용 가능. isValid() == true
RETRY    : 일시 오류/토큰 거부. isValid() == false.
           다음 300초 주기까지 기다린 뒤 갱신 재시도
TERMINAL : 복구 불가. accessToken() == null.
           해당 게임 세션에서는 재시작 전까지 복구되지 않음
```

중요: `RETRY` 상태에서도 `accessToken()`은 마지막 토큰을 반환할 수 있습니다. 그래서 **토큰이 null인지만 확인하면 안 되고 `isValid()` 또는 리스너의 상태를 함께 확인해야 합니다.**

`CoreAuth`가 만료 5분 전 refresh를 자동 수행하고 300초 주기로 verify/refresh를 재시도합니다. 거래지원모드가 `/v1/mod/refresh`를 직접 호출할 필요는 없습니다.

## 5. 다른 보안모드들의 적용 패턴

현재 은월 보안모드들은 아래 패턴을 사용합니다.

### 패턴 A: 시작 시 인증 확인 후 기능 등록

`EunwolTelemetryClient` 등은 클라이언트 초기화 시 `isValid()`를 확인하고, 유효할 때만 핸들러/폴링을 등록합니다.

```java
EunwolCore.auth();
if (!EunwolCore.auth().isValid()) {
    LOG.warn("런처 토큰이 유효하지 않아 기능을 등록하지 않습니다.");
} else {
    // 폴링/이벤트 등록
}
```

### 패턴 B: 매 요청마다 accessToken 적용

채팅 모드의 `ApiAuth.apply(...)`가 대표적입니다.

```java
String token = EunwolCore.auth().accessToken();
if (token != null && !token.isBlank()) {
    builder.header("Authorization", "Bearer " + token);
}
```

### 패턴 C: 폴링 전 isValid 확인

```java
public static void tick() {
    if (!EunwolCore.auth().isValid()) {
        return;
    }
    // 폴링 실행
}
```

### 패턴 D: 401 수신 시 토큰 거부 알림

```java
if (response.statusCode() == 401) {
    EunwolCore.auth().rejectAccessToken("trade sync 401");
    return;
}
```

`rejectAccessToken`은 즉시 refresh를 실행하는 메서드가 아닙니다. 상태를 `RETRY`로 바꾸고 다음 300초 주기에 코어가 refresh를 재시도하게 합니다.

## 6. 거래지원모드 권장 구조

### 6.1 `TradeAuth` 래퍼 추가

거래지원모드에 아래와 같은 인증 래퍼를 두는 것을 권장합니다.

```java
package com.eunwol.villagetrade.api;

import com.eunwol.core.EunwolCore;
import java.net.http.HttpRequest;

public final class TradeAuth {
    private static volatile boolean available;

    private TradeAuth() {
    }

    public static void init() {
        EunwolCore.auth();
        EunwolCore.auth().addListener(valid -> available = valid);
    }

    public static boolean isAvailable() {
        return available
                && EunwolCore.auth().isValid()
                && EunwolCore.auth().accessToken() != null;
    }

    public static void apply(HttpRequest.Builder builder) {
        String token = EunwolCore.auth().accessToken();
        if (token != null && !token.isBlank()) {
            builder.header("Authorization", "Bearer " + token);
        }
    }

    public static void onUnauthorized() {
        available = false;
        EunwolCore.auth().rejectAccessToken("trade api 401");
    }
}
```

주의: `addListener` 콜백은 코어 인증 스레드에서 호출될 수 있습니다. 콜백에서 Minecraft UI를 직접 조작하지 말고, 필요하면 `Minecraft.getInstance().execute(...)`로 넘기세요.

### 6.2 `HttpJson` 수정

`com/eunwol/villagetrade/api/HttpJson.java`에서 `EUNWOL_TRADE_TOKEN`을 읽는 부분을 제거합니다.

```java
// 예전 방식 - 사용 금지
String token = System.getenv("EUNWOL_TRADE_TOKEN");
```

요청마다 현재 토큰을 가져와 헤더에 적용합니다.

```java
HttpRequest.Builder builder = HttpRequest.newBuilder(uri)
    .header("Content-Type", "application/json");

TradeAuth.apply(builder);

HttpRequest request = builder.build();
```

`accessToken()`을 static 필드나 게임 시작 시점 변수에 저장하지 마세요. 토큰이 회전되면 새 값을 읽어야 합니다.

### 6.3 폴링 시작/중지

거래지원모드의 mission sync/폴링은 인증이 없을 때 요청을 보내지 않아야 합니다.

```java
private static void pollTradeSync() {
    if (!TradeAuth.isAvailable()) {
        return;
    }

    // HttpJson을 통해 요청
    HttpResponse<String> response = sendSync();

    if (response.statusCode() == 401) {
        TradeAuth.onUnauthorized();
        return;
    }

    if (response.statusCode() == 200) {
        // 정상 처리
    }
}
```

청구/수락/취소/철회/신청 생성 같은 모든 거래지원 API 요청에도 같은 인증 헤더를 적용합니다.

### 6.4 UI 동작

인증 상태가 `false`일 때는:

- trading mission 요청을 중단
- "인증 대기 중" 또는 "토큰 갱신 중"으로 표시
- 401을 반복 호출하지 않음
- 인증이 다시 `true`가 되면 폴링 재개

`addListener`에서 `available`을 갱신하므로, 다음 폴링 주기부터 자동으로 재개할 수 있습니다.

## 7. 다른 보안모드와 맞추기 위한 체크리스트

```text
[ ] fabric.mod.json에 eunwolcore >= 1.0.9 의존성 추가
[ ] eunwolcore-core-1.0.9+26.2.jar을 compileOnly로 참조
[ ] 코어 JAR을 거래지원 JAR에 포함/shade하지 않음
[ ] EUNWOL_TRADE_TOKEN 직접 참조 제거
[ ] /v1/mod/refresh 직접 호출하지 않음
[ ] 요청마다 EunwolCore.auth().accessToken() 사용
[ ] 폴링 전 isValid()/인증 상태 확인
[ ] 401 시 rejectAccessToken 호출
[ ] 401 이후 요청 폭주 방지
[ ] TERMINAL 상태는 게임 재시작 전 복구되지 않음을 UI/로그에 반영
[ ] 로그에 토큰 값을 출력하지 않음
```

## 8. 테스트 방법

```text
1. 게임 실행 후 거래지원 mission sync가 정상 동작하는지 확인
2. /v1/mod/refresh로 토큰 회전 후에도 거래지원 요청이 성공하는지 확인
3. 대시보드 보안 이벤트에서 /api/v1/trade/... 경로의
   mod_api_token_invalid가 더 이상 증가하지 않는지 확인
4. 게임을 재시작한 뒤에도 동일하게 정상 동작하는지 확인
```

## 9. 전달 파일

```text
eunwolcore-core-1.0.9+26.2.jar
eunwolcore-core-1.0.9+26.2-sources.jar
README.md
```
