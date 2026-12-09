param(
    [string]$Message = "",
    [switch]$SyncOnly
)

$ErrorActionPreference = "Stop"
$repo = Split-Path $PSScriptRoot -Parent
$key = Join-Path $repo ".verify\deploy.key"
$vm = "ubuntu@129.225.136.39"
$vmRepo = "/opt/eunwol/repo"

if (-not $SyncOnly) {
    if ([string]::IsNullOrWhiteSpace($Message)) {
        throw "커밋 메시지를 -Message 로 지정해 주세요."
    }
    if ($Message -notmatch '[가-힣]') {
        throw "커밋 메시지는 한글로 작성해 주세요."
    }

    git -C $repo add -A
    if ($LASTEXITCODE -ne 0) { throw "git add 실패" }

    $hasChanges = -not [string]::IsNullOrWhiteSpace((git -C $repo status --porcelain) -join "")
    if ($hasChanges) {
        git -C $repo commit -m $Message
        if ($LASTEXITCODE -ne 0) { throw "git commit 실패" }
    }
}

$branch = (git -C $repo rev-parse --abbrev-ref HEAD).Trim()
if ([string]::IsNullOrWhiteSpace($branch)) { throw "현재 브랜치를 확인할 수 없습니다." }

git -C $repo push origin $branch
if ($LASTEXITCODE -ne 0) { throw "GitHub push 실패" }

if ($branch -eq "main") {
    if (-not (Test-Path $key)) { throw "VM SSH 키가 없습니다: $key" }

    $remoteScript = "set -e; cd $vmRepo; git fetch origin; git pull --ff-only origin main; git log --oneline -1"
    $result = ssh -i $key -o BatchMode=yes -o StrictHostKeyChecking=accept-new $vm $remoteScript 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "VM 소스 동기화 실패: $($result -join ' ')"
    }
    $result | ForEach-Object { Write-Output $_ }
}

Write-Output "launcher source synced: $branch"
