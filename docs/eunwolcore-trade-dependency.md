# 거래지원모드 eunwolcore 의존성 안내

거래지원모드가 토큰 회전을 따라가도록 `eunwolcore`의 `CoreAuth`를 사용하는 방법입니다.

## 1. 런타임 모드 의존성

`fabric.mod.json`의 `depends`에 다음을 추가합니다.

```json
"eunwolcore": ">=1.0.9"
```

현재 배포 중인 코어 모드 정보:

```text
mod id       : eunwolcore
mod version  : 1.0.9+26.2
Java package : com.eunwol.core
```

## 2. 빌드 의존성

현재 코어 JAR은 Maven 저장소에 게시되어 있지 않습니다. 아래 JAR을 `libs/`에 넣고 `compileOnly`로 참조합니다.

```text
eunwolcore-core-1.0.9+26.2.jar
```

```gradle
dependencies {
    compileOnly files('libs/eunwolcore-core-1.0.9+26.2.jar')
}
```

런처가 `eunwolcore`를 별도 보안 모드로 주입하므로, 거래지원모드 JAR 안에 코어를 포함하거나 shade하지 마세요.

## 3. 토큰 사용 방법

거래지원모드의 `com/eunwol/villagetrade/api/HttpJson.java`에서 `EUNWOL_TRADE_TOKEN`을 읽는 부분을 제거하고, 요청마다 현재 access token을 가져옵니다.

```java
import com.eunwol.core.EunwolCore;

if (!EunwolCore.auth().isValid()) {
    // 인증이 준비되지 않음. 요청을 보내지 않거나 기존 상태로 유지
    return;
}

String token = EunwolCore.auth().accessToken();
if (token == null || token.isBlank()) {
    return;
}

HttpRequest request = HttpRequest.newBuilder(uri)
    .header("Authorization", "Bearer " + token)
    .header("Content-Type", "application/json")
    // ...
    .build();
```

핵심은 **요청할 때마다 `EunwolCore.auth().accessToken()`을 호출**하는 것입니다. 게임 시작 때 받은 값을 필드나 static 변수에 저장하면 회전된 토큰을 따라가지 못합니다.

`EUNWOL_MOD_REFRESH`를 직접 읽거나 `/v1/mod/refresh`를 거래지원모드가 따로 호출할 필요는 없습니다. `CoreAuth`가 갱신을 담당합니다.

## 4. 401 처리

거래지원모드가 오래된 토큰으로 401을 받으면 반복 요청하지 말고 `rejectAccessToken`으로 코어에 알려 주세요.

```java
if (response.statusCode() == 401) {
    EunwolCore.auth().rejectAccessToken("trade sync 401");
    return;
}
```

## 5. 확인할 것

```text
1. EUNWOL_TRADE_TOKEN 문자열 참조가 HttpJson에 남아 있지 않은지
2. 요청마다 accessToken()을 호출하는지
3. 게임 시작 후 토큰 회전 뒤에도 거래지원 sync가 계속 성공하는지
4. 서버 보안 이벤트에 mod_api_token_invalid가 더 이상 쌓이지 않는지
```

## 예전 방식 (사용하지 말 것)

```java
// 고정 토큰이므로 토큰 회전 시 만료/무효화됨
String token = System.getenv("EUNWOL_TRADE_TOKEN");
```
