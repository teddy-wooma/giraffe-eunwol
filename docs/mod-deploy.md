# 모드 배포 대시보드

## 접근 권한

- 대시보드 메인(`/`) : 관리자 역할만 접근
- 모드 배포 페이지(`/mods`) : 관리자 또는 개발자 역할
- 승인/거절 : 관리자 역할만 가능
- 업로드/승인 요청 : 관리자 또는 개발자 역할

Discord 역할 ID는 `backend/.env`에 설정합니다.

```text
DISCORD_ADMIN_ROLE_ID=<관리자 역할 ID>
DISCORD_DEVELOPER_ROLE_ID=<개발자 역할 ID>
```

`개발자` 역할이 없으면 Discord 서버에서 역할을 먼저 만들고 ID를 위 값에 넣습니다.
봇에 `Manage Roles` 권한이 없으면 봇이 자동으로 역할을 만들지 못합니다.

## 흐름

```text
개발자/관리자 JAR 업로드
→ mod_submissions에 pending 저장
→ 관리자가 /mods에서 확인
→ 승인
  ├ 같은 mod id: 현재 버전과 비교해 더 높은 버전만 업데이트
  ├ 새 mod id: 신규 배포 모듈 추가
  └ 현재 이하 버전: 승인 거부(409)
→ JAR를 /var/www/eunwol/dist-mods에 저장
→ /var/www/eunwol/launcher/distribution.json 갱신
```

승인 시 `distribution.json`은 타임스탬프 백업을 남긴 뒤 원자적으로 교체합니다.
같은 버전 이하를 승인하려고 하면 배포하지 않고 거부합니다.

## 배포 켜기/끄기

현재 배포 모드 목록의 체크박스로 관리자가 모드별 배포를 켜고 끌 수 있습니다.
체크박스 변경은 즉시 저장되지 않고 **배포 상태 저장** 버튼을 눌러야 서버에 반영됩니다.

- 끄기: `distribution.json`의 `disabledModules`로 이동하고 배포 목록에서 제외합니다.
- 켜기: 다시 `modules`로 이동합니다.
- 보안 모드: 보안 manifest의 `disabled` 플래그로 켜고 끕니다.
- 새 런처(1.0.72+)는 꺼진 일반 모드의 로컬 JAR를 삭제하지 않고 `.jar.disabled`로 이름을 바꿔 게임 로드에서 제외합니다.
- 다시 켜면 `.jar.disabled`를 원래 이름으로 복원합니다.
- 꺼진 보안 모드는 캐시를 삭제하지 않고 로드 대상에서만 제외하며, 다시 켜면 기존 캐시를 재사용합니다.

## 업로드 규칙

업로드 시 **신규 모드 추가 / 버전 업데이트** 중 하나를 반드시 선택하고 내용을 입력합니다.

- 신규 모드 추가: 정확한 기능 입력, 현재 배포 중이 아닌 mod id만 허용
- 버전 업데이트: 수정된 내용 입력, **업데이트할 기존 모드를 반드시 선택**, 현재 배포 중인 모드만 허용, 현재 버전보다 높아야 함

버전 업데이트에서 JAR의 mod id가 선택한 기존 모드와 다르면 선택한 모드의 메타데이터를 유지하고
JAR의 실제 mod id를 `jarModId`로 기록합니다. (이름·패키지명 변경 대응)

입력한 내용은 승인 요청과 버전 내역에 표시됩니다.

## 보안 모드

보안 모드 manifest(`/var/www/eunwol/secure-mods/manifest.json`)의 모드도 현재 배포 모드 목록에 함께 표시합니다.
보안 모드는 별도 manifest로 관리되므로 일반 모드의 삭제·롤백 요청 대상에서는 제외됩니다.

관리자는 `/mods`의 **보안 모드 업데이트**에서 보안 모드를 직접 업데이트할 수 있습니다.
개발자는 같은 영역에서 보안 모드 업데이트를 **승인 요청**할 수 있고, 관리자가 승인해야 반영됩니다.
업로드한 JAR는 기존 보안 키로 AES-256-GCM 암호화하고, manifest와 manifest.sig를 함께 갱신합니다.
현재 버전보다 높은 버전만 허용하며 이전 파일은 삭제하지 않습니다.

보안 모드 버전 내역에서 이전 버전을 선택해 롤백 요청도 가능합니다. 승인 시 manifest 버전이 변경되며,
개발자는 보안 모드 삭제 요청을 보낼 수 없습니다.

## 삭제 요청

`/mods`의 현재 배포 모드 목록에서 개발자·관리자는 모드별로 삭제 요청을 보낼 수 있습니다.
관리자가 승인하면 `distribution.json`에서 해당 모듈이 제거됩니다. JAR 파일은 삭제하지 않고 보관합니다.

```text
GET  /api/mod-deploy/installed
GET  /api/mod-deploy/delete-requests
POST /api/mod-deploy/delete-requests
POST /api/mod-deploy/delete-requests/{id}/approve
POST /api/mod-deploy/delete-requests/{id}/reject
```

## 버전 내역 · 롤백

`/mods`의 현재 배포 모드 목록에서 **버전 내역**을 열면 해당 모드의 이전 JAR와 승인 기록을 합쳐
버전·수정 내용·커밋/배포일을 보여줍니다. 수정 내용은 승인 요청 메모를 사용하고, 기록이 없으면 `-`로 표시합니다.

개발자·관리자는 현재 버전보다 이전인 사용 가능한 버전을 선택해 롤백 요청을 보낼 수 있습니다.
관리자 승인 시 배포 인덱스의 버전이 선택한 버전으로 바뀌고, 기존 JAR는 삭제하지 않습니다.

```text
GET  /api/mod-deploy/versions?modId=...
GET  /api/mod-deploy/rollback-requests
POST /api/mod-deploy/rollback-requests
POST /api/mod-deploy/rollback-requests/{id}/approve
POST /api/mod-deploy/rollback-requests/{id}/reject
```

## 디스코드 알림

승인 요청이 생기면 봇이 `MOD_APPROVAL_CHANNEL_ID`(기본 `1569637541039181905`)에
런처 승인 요청과 같은 형식의 포럼 스레드를 생성합니다.

- 스레드에서 `승인` / `거절` 버튼 또는 댓글 사용 가능
- 대시보드에서 처리한 결과도 다음 폴링 때 스레드에 반영
- 이미 알림을 만든 요청은 중복 생성하지 않음

```text
MOD_APPROVAL_CHANNEL_ID=1569637541039181905
```

## API

```text
GET  /api/mod-deploy/submissions
POST /api/mod-deploy/submissions
POST /api/mod-deploy/submissions/{id}/approve
POST /api/mod-deploy/submissions/{id}/reject
```

업로드 본문:

```json
{
  "filename": "example-1.0.0.jar",
  "contentBase64": "<base64>"
}
```

최대 업로드 크기는 25MB입니다. `fabric.mod.json`이 있어야 하며 `id`, `version`을 읽습니다.

## 저장 위치

```text
업로드 파일       /var/lib/eunwol/mod-uploads/
배포 JAR          /var/www/eunwol/dist-mods/
배포 인덱스       /var/www/eunwol/launcher/distribution.json
```

## 서버 설정

`eunwol-backend.service`에서 아래 경로에 쓰기 권한이 필요합니다.

```ini
ReadWritePaths=/var/lib/eunwol /var/www/eunwol/launcher /var/www/eunwol/dist-mods
```
