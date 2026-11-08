#Requires -Version 5.1
<#
.SYNOPSIS
    Проверка зависимости imap/imap-proto проекта АРТУС: устарела ли цепочка
    и исправлен ли future-incompat дефект в апстриме. ТОЛЬКО ЧТЕНИЕ —
    ничего в проекте не меняет: Cargo.lock читается, crates.io опрашивается
    по API, исходники крейта скачиваются во временную папку (-Deep).
.DESCRIPTION
    Не требует прав Администратора.
    Проверки:
      [1] заблокированные версии imap / imap-proto из Cargo.lock;
      [2] последняя стабильная версия imap на crates.io и её требование к imap-proto;
      [3] позволяет ли требование (^semver) версию новее заблокированной;
      [4] (-Deep) есть ли в новых исходниках imap-proto проблемный macros.rs/nom;
      [5] вышел ли стабильный imap 3.x (путь миграции).
    Лог: Check-ImapProto.log рядом со скриптом.
.PARAMETER ProjectLock
    Путь к Cargo.lock проекта (по умолчанию: ..\artus\src-tauri\Cargo.lock).
.PARAMETER Deep
    Дополнительно скачать исходники imap-proto и проверить, убран ли дефект.
.EXAMPLE
    .\Check-ImapProto.ps1            # быстрая проверка по API
    .\Check-ImapProto.ps1 -Deep      # + разбор исходников крейта
#>
param(
    [string]$ProjectLock = '',
    [switch]$Deep
)

$ErrorActionPreference = 'SilentlyContinue'
$ScriptVersion = '1.0'
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Log = Join-Path $ScriptDir 'Check-ImapProto.log'
$UA = 'artus-dep-check/1.0 (local diagnostic script)'

function Write-Log([string]$msg) {
    Add-Content -LiteralPath $Log -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg" -Encoding UTF8 -ErrorAction SilentlyContinue
}
function Out([string]$msg) { Write-Host $msg; Write-Log $msg }

# PS 5.1: TLS 1.2 по умолчанию выключен — включаем для Invoke-RestMethod
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

# --- путь к Cargo.lock по умолчанию: ../artus/src-tauri относительно скрипта ---
if (-not $ProjectLock) {
    $ProjectLock = Join-Path (Split-Path -Parent $ScriptDir) 'artus\src-tauri\Cargo.lock'
}
if (-not (Test-Path -LiteralPath $ProjectLock)) {
    Out("ОШИБКА: Cargo.lock не найден: $ProjectLock"); if ($psISE -or $env:ZECheck) { return } else { exit 1 }
}

# --- crates.io API с обработкой сбоев сети ---
function Get-CratesApi([string]$url) {
    try {
        return Invoke-RestMethod -Uri $url -Headers @{ 'User-Agent' = $UA } -TimeoutSec 20
    } catch {
        Out("ОШИБКА запроса ${url}: $($_.Exception.Message)")
        return $null
    }
}

# --- разбор caret-требования Cargo: разрешает ли оно версию новее $current ---
# ^0.10 -> >=0.10.0, <0.11.0 (для 0.x минор = мажор); ^2.4 -> <3.0.0
function Test-ReqAllowsNewer([string]$req, [string]$current, [string]$candidate) {
    $r = $req.Trim()
    if ($r.StartsWith('^')) { $r = $r.Substring(1) }
    $rp = $r.Split('.')
    $cp = $candidate.Split('.')
    $cur = $current.Split('.')
    if ($rp.Count -lt 1) { return $false }
    $rMajor = [int]$rp[0]
    if ($rMajor -gt 0) {
        # диапазон до следующего мажора
        return ([int]$cp[0] -gt $rMajor) -and ($cp[0] -gt 0) -and ([int]$cp[0] -ge [int]$cur[0])
    }
    if ($rp.Count -ge 2) {
        # ^0.x: разрешён только этот минор — кандидат должен быть тем же минором и новее патчем
        return ([int]$cp[0] -eq 0) -and ([int]$cp[1] -eq [int]$rp[1]) -and ([int]$cp[2] -gt [int]$cur[2])
    }
    return $false
}

Out("=== Проверка imap/imap-proto (скрипт v$ScriptVersion) ===")
Out("Cargo.lock: $ProjectLock")

# --- [1] заблокированные версии ---
$lockText = Get-Content -LiteralPath $ProjectLock -Raw -Encoding UTF8
function Get-LockVersion([string]$pkg) {
    # блок [[package]] name = "..." version = "..."
    $m = [regex]::Match($lockText, 'name\s*=\s*"' + [regex]::Escape($pkg) + '"\s*\r?\nversion\s*=\s*"([^"]+)"')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}
$lockedImap = Get-LockVersion 'imap'
$lockedProto = Get-LockVersion 'imap-proto'
Out("Заблокировано: imap=$lockedImap, imap-proto=$lockedProto")
if (-not $lockedImap -or -not $lockedProto) { Out('ОШИБКА: не удалось разобрать Cargo.lock.'); return }

# --- [2]-[3] последняя стабильная imap и её требование к imap-proto ---
$imapInfo = Get-CratesApi 'https://crates.io/api/v1/crates/imap'
if ($imapInfo) {
    $latestImap = $imapInfo.crate.max_stable_version
    Out("Последняя стабильная imap: $latestImap (у нас $lockedImap)")
    $alphas = @($imapInfo.versions | Where-Object { $_.num -like '3.0.0-alpha*' })
    if ($alphas.Count -gt 0) { Out("imap 3.x: только альфа ($($alphas[0].num)) — стабильного миграционного пути пока нет") }
    if ($latestImap -ne $lockedImap) {
        $deps = Get-CratesApi "https://crates.io/api/v1/crates/imap/$latestImap/dependencies"
        $protoReq = ($deps.dependencies | Where-Object { $_.crate_id -eq 'imap-proto' } | Select-Object -First 1).req
        Out("Требование imap $latestImap к imap-proto: $protoReq")
        # разрешает ли новое требование версию новее нашей
        $newerProto = (Get-CratesApi 'https://crates.io/api/v1/crates/imap-proto').crate.max_stable_version
        if ($protoReq -and $newerProto -and (Test-ReqAllowsNewer $protoReq $lockedProto $newerProto)) {
            Out("ВЕРДИКТ: обновление решается штатно — 'cargo update -p imap' поднимет цепочку (imap-proto $lockedProto -> $newerProto)")
        } else {
            Out("ВЕРДИКТ: обновление imap не поднимет imap-proto выше $lockedProto — пин остаётся")
        }
    } else {
        Out('imap у нас последней стабильной версии — обновляться нечему')
    }
}

# --- [4] -Deep: в новых исходниках imap-proto ещё есть проблемный macros.rs/nom? ---
if ($Deep) {
    $protoInfo = Get-CratesApi 'https://crates.io/api/v1/crates/imap-proto'
    if ($protoInfo) {
        $newestProto = $protoInfo.crate.max_stable_version
        $tmp = Join-Path $env:TEMP "imap-proto-check-$newestProto.crate"
        Out("Скачиваю imap-proto $newestProto для проверки исходников...")
        $ok = $false
        try {
            Invoke-WebRequest -Uri "https://crates.io/api/v1/crates/imap-proto/$newestProto/download" -OutFile $tmp -Headers @{ 'User-Agent' = $UA } -TimeoutSec 60 | Out-Null
            $ok = (Test-Path -LiteralPath $tmp) -and ((Get-Item -LiteralPath $tmp).Length -gt 0)
        } catch { Out("ОШИБКА скачивания: $($_.Exception.Message)") }
        if ($ok) {
            $listing = & tar -tzf $tmp 2>$null
            # маркер дефекта — nom-макросы в src/macros.rs (в переписанных версиях файла нет)
            $hasMacros = @($listing | Where-Object { $_ -match 'src/macros\.rs$' })
            if ($hasMacros.Count -gt 0) {
                Out("imap-proto ${newestProto}: macros.rs ЕЩЁ ЕСТЬ — дефект, вероятно, не исправлен")
            } else {
                Out("imap-proto ${newestProto}: macros.rs НЕТ (парсер переписан) — future-incompat дефект исправлен апстримом")
            }
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

Out('=== Готово (проект не изменён) ===')
