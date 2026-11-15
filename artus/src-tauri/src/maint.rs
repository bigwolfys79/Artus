//! Этап 39: системное обслуживание — whitelist-операции (chkdsk, sfc, DISM,
//! defrag, cleanmgr, mdsched) и удаление программ (winget/MSI/UninstallString).
//!
//! Безопасность по построению:
//!   • op — enum в Rust, командную строку строим сами; свободной shell-строки
//!     нет (история диалога может быть отравлена через webAnswer);
//!   • буква диска — ровно одна A-Z, с проверкой существования тома;
//!   • строки удаления берутся ТОЛЬКО из реестра/пакетов (discovery), exe
//!     проверяется кавычно-безопасным сплитом, системные компоненты — блок-лист;
//!   • права: ops с needs_admin всегда идут через `Start-Process -Verb RunAs`
//!     (детект админа не нужен — UAC сам спросит, отказ ловим маркером).
//!
//! Механика долгих операций: скрипт пишет результат в {token}.json (UTF-8),
//! фронт опрашивает maint_status, отдельный вотчер шлёт Windows-тост даже
//! если окно закрыли. Elevated-процесс вне Job Object — переживает выход
//! АРТУСА (chkdsk не убиваем посреди работы) — это фича, см. этап-план 39.
//!
//! Максимальное логирование: [maint] eprintln на каждый шаг + debug.log
//! (debug_trace) на ключевые события.

use crate::util::{data_dir, CreationFlags};
use crate::{tr, trf};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

const NO_WINDOW: u32 = 0x08000000; // CREATE_NO_WINDOW
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(30);
/// Вотчер результата: максимум 6 часов (chkdsk/DISM бывают многочасовыми).
const WATCHER_CAP: Duration = Duration::from_secs(6 * 3600);
const WATCHER_STEP: Duration = Duration::from_secs(5);

// ── Структуры (snake_case поля — фронт зеркалит как есть, как DiskInfo) ──────

#[derive(Serialize)]
pub struct MaintStart {
    pub token: String,
    /// "async" — ждать результата через maint_status; "launch" — окно открыто.
    pub mode: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct MaintResult {
    pub ok: bool,
    pub exit: i32,
    pub output: String,
    #[serde(default)]
    pub marker: String, // "" | uac_declined | ps_error | launch_failed | winget_failed
}

#[derive(Serialize)]
pub struct MaintStatus {
    pub running: bool,
    pub done: bool,
    pub ok: bool,
    pub exit: i32,
    pub output: String,
    pub marker: String,
    pub elapsed_sec: u64,
    pub op: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct MaintApp {
    pub name: String,
    /// msi | exe | uwp
    pub kind: String,
    /// GUID / имя ключа реестра / PackageFullName
    pub key: String,
    /// UninstallString (для оконного режима)
    pub ustr: String,
    /// QuietUninstallString (для тихого режима exe)
    pub qstr: String,
    /// HKLM (машинная установка) — тихое удаление требует прав
    pub machine: bool,
    /// Системный компонент — удалять не даём (discovery не отдаёт — считаем false)
    #[serde(default)]
    pub blocked: bool,
}

// ── Каталог операций (enum; расширение = новая строка здесь + desc в maint.ts) ──

/// (нужны права администратора, командная строка)
fn op_spec(op: &str, drive: &str) -> Option<(bool, String)> {
    let d = drive.to_uppercase();
    match op {
        // только чтение — анализирует, ничего не меняет
        "disk_scan" => Some((true, format!("chkdsk {d}: /scan"))),
        // echo Y — ответ «да» на расписание проверки занятого тома
        "disk_fix" => Some((true, format!("echo Y|chkdsk {d}: /F"))),
        "sfc" => Some((true, "sfc /scannow".into())),
        "dism" => Some((true, "DISM /Online /Cleanup-Image /RestoreHealth".into())),
        "defrag" => Some((true, format!("defrag {d}: /O"))),
        // START: — операции «открыть окно», результат пишется сразу
        "cleanup" => Some((false, "START:cleanmgr.exe".into())),
        "memtest" => Some((false, "START:mdsched.exe".into())),
        _ => None,
    }
}

/// Для операций с диском нужна буква.
fn op_needs_drive(op: &str) -> bool {
    matches!(op, "disk_scan" | "disk_fix" | "defrag")
}

/// Честный разбор кодов выхода: chkdsk 0/1/2 — норма (2 = «нужен /f» для scan,
/// «очистка выполнена» для fix). Для disk_scan 3 — это «найдены ошибки, но /f
/// не указан»: валидный итог скана, вердикт формирует фронт по выводу;
/// для disk_fix 3 — реальный провал (не исправлено).
fn op_ok(op: &str, code: i32) -> bool {
    match op {
        "disk_scan" => (0..=3).contains(&code),
        "disk_fix" => (0..=2).contains(&code),
        "sfc" | "dism" | "defrag" | "uninstall" | "cleanup" | "memtest" => code == 0,
        _ => code == 0,
    }
}

fn op_title(op: &str, drive: &str) -> String {
    let d = drive.to_uppercase();
    match op {
        "disk_scan" => trf!("Проверка диска {d}", "Drive {d} scan"),
        "disk_fix" => trf!("Исправление ошибок на диске {d}", "Drive {d} repair"),
        "sfc" => tr!("Проверка системных файлов", "System files check"),
        "dism" => tr!("Восстановление образа Windows", "Windows image repair"),
        "defrag" => trf!("Дефрагментация диска {d}", "Drive {d} defrag"),
        "cleanup" => tr!("Очистка диска", "Disk cleanup"),
        "memtest" => tr!("Проверка памяти", "Memory check"),
        "uninstall" => tr!("Удаление программы", "Program uninstall"),
        _ => tr!("Обслуживание", "Maintenance"),
    }
}

// ── Вспомогательное ──────────────────────────────────────────────────────────

/// Строка для вставки в одинарные кавычки PowerShell.
fn psq(s: &str) -> String {
    s.replace('\'', "''")
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

static TOKEN_SEQ: AtomicU64 = AtomicU64::new(0);

fn new_token() -> String {
    format!("{}_{}", now_ms(), TOKEN_SEQ.fetch_add(1, Ordering::Relaxed))
}

/// Токен — только цифры и «_»: подставляется в пути файлов.
fn token_valid(token: &str) -> bool {
    !token.is_empty() && token.len() <= 40 && token.chars().all(|c| c.is_ascii_digit() || c == '_')
}

/// Лог: и в debug.log (приёмка любит файл), и в stderr.
fn mlog(app: &AppHandle, msg: &str) {
    eprintln!("[maint] {msg}");
    crate::meta::debug_trace(app.clone(), format!("maint: {msg}"));
}

/// Блок-лист системных компонентов (подстроки, без учёта регистра).
const BLOCKLIST: &[&str] = &[
    "microsoft edge",
    "edgeupdate",
    "webview2",
    "visual c++",
    "redistributable",
    "microsoft store",
    "драйвер",
    "driver",
    "directx",
];

fn is_blocked(name: &str) -> bool {
    let low = name.to_lowercase();
    BLOCKLIST.iter().any(|b| low.contains(b))
}

/// `"C:\...\uninst.exe" /silent` → (exe, args); без кавычек — до первого пробела.
fn split_cmdline(s: &str) -> Option<(String, String)> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(rest) = s.strip_prefix('"') {
        let end = rest.find('"')?;
        Some((rest[..end].to_string(), rest[end + 1..].trim().to_string()))
    } else {
        match s.find(' ') {
            Some(idx) => Some((s[..idx].to_string(), s[idx + 1..].trim().to_string())),
            None => Some((s.to_string(), String::new())),
        }
    }
}

/// Имя программы/строки удаления: без кавычек, пайпов, переносов.
fn name_valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && !s
            .chars()
            .any(|c| matches!(c, '"' | '\'' | '|' | ';' | '<' | '>' | '`' | '\n' | '\r'))
}

fn work_dir(app: &AppHandle) -> PathBuf {
    let dir = data_dir(app).join("maint");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn read_utf8(p: &Path) -> Option<String> {
    let raw = std::fs::read(p).ok()?;
    let s = String::from_utf8_lossy(&raw);
    // Out-File utf8 (PS 5.1) пишет BOM — срезаем
    Some(s.trim_start_matches('\u{feff}').trim().to_string())
}

fn write_file(p: &Path, content: &str) -> Result<(), String> {
    std::fs::write(p, content).map_err(|e| {
        trf!(
            "не удалось записать {}: {e}",
            "failed to write {}: {e}",
            p.display()
        )
    })
}

/// Прочитать результат операции (None — ещё идёт).
fn read_result(dir: &Path, token: &str) -> Option<MaintResult> {
    let text = read_utf8(&dir.join(format!("{token}.json")))?;
    if text.is_empty() {
        return None;
    }
    serde_json::from_str(&text).ok()
}

#[derive(Serialize, Deserialize)]
struct MetaFile {
    op: String,
    started_ms: u128,
}

fn read_meta(dir: &Path, token: &str) -> Option<MetaFile> {
    let text = read_utf8(&dir.join(format!("{token}.meta.json")))?;
    serde_json::from_str(&text).ok()
}

/// Разовое выполнение PS-скрипта с таймаутом (discovery: реестр + UWP — секунды,
/// но машину под нагрузкой не угадаешь — убиваем по таймауту честной ошибкой).
fn run_ps_file(path: &Path, timeout: Duration) -> Result<(), String> {
    let mut child = Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(path)
        .creation_flags(NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            trf!(
                "PowerShell не запустился: {e}",
                "PowerShell failed to start: {e}"
            )
        })?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => return Ok(()),
            None if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(tr!(
                    "скрипт не завершился за отведённое время",
                    "the script did not finish within the time limit"
                ));
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// Вотчер результата: шлёт тост по завершении независимо от фронта
/// (окно могли закрыть). Кап 6 часов — молчаливый выход с логом.
fn spawn_watcher(app: AppHandle, token: String, op: String, drive: String) {
    std::thread::spawn(move || {
        let dir = work_dir(&app);
        let started = Instant::now();
        loop {
            std::thread::sleep(WATCHER_STEP);
            if let Some(res) = read_result(&dir, &token) {
                let label = op_title(&op, &drive);
                let body = if res.marker == "uac_declined" {
                    tr!("Запрос прав отклонён", "The elevation prompt was declined")
                } else if res.ok {
                    tr!("Готово — подробности в чате", "Done — details in chat")
                } else {
                    tr!(
                        "Завершилось с ошибкой — подробности в чате",
                        "Finished with an error — details in chat"
                    )
                };
                if let Err(e) = app
                    .notification()
                    .builder()
                    .title(trf!("АРТУС: {label}", "ARTUS: {label}"))
                    .body(body)
                    .show()
                {
                    eprintln!("[maint] тост не удался: {e}");
                }
                mlog(
                    &app,
                    &format!(
                        "watcher: {token} done ok={} exit={} marker={}",
                        res.ok, res.exit, res.marker
                    ),
                );
                return;
            }
            if started.elapsed() > WATCHER_CAP {
                mlog(
                    &app,
                    &format!("watcher: {token} — кап 6 часов, результата нет"),
                );
                return;
            }
        }
    });
}

/// Убрать файлы прошлых запусков старше 7 дней (best-effort).
fn cleanup_old(app: &AppHandle) {
    let dir = work_dir(app);
    let week = Duration::from_secs(7 * 24 * 3600).as_secs();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            let age = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .map(|d| d.as_secs());
            if age.map(|a| a > week).unwrap_or(false) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

// ── Шаблоны скриптов ─────────────────────────────────────────────────────────

/// Внутренний скрипт долгой операции: cmd-строка → сырой файл → декод
/// (sfc отдаёт UTF-16 при перенаправлении — детектим по доле нулевых байт),
/// результат в JSON.
/// Путь сырого вывода интерполируется в cmd-строку НАПРЯМУЮ: cmd не знает
/// PS-переменных, и `> "$raw"` создавал файл с буквальным именем `$raw`
/// в System32 (кейс приёмки 15.11.2026), а ReadAllBytes падал с ps_error.
fn inner_async_script(res: &Path, raw: &Path, cmdline: &str) -> String {
    let cmdline_full = format!("{} > \"{}\" 2>&1", cmdline, raw.display());
    format!(
        r#"$ErrorActionPreference = 'Continue'
$res = '{}'
$raw = '{}'
try {{
  cmd.exe /c '{}'
  $code = $LASTEXITCODE
  $bytes = [IO.File]::ReadAllBytes($raw)
  $nulls = 0
  for ($i = 1; $i -lt $bytes.Length; $i += 2) {{ if ($bytes[$i] -eq 0) {{ $nulls++ }} }}
  $ratio = if ($bytes.Length -gt 4) {{ $nulls / ($bytes.Length / 2) }} else {{ 0 }}
  if ($ratio -gt 0.25) {{ $text = [Text.Encoding]::Unicode.GetString($bytes) }}
  else {{ $text = [Console]::OutputEncoding.GetString($bytes) }}
  # прогресс chkdsk и строки-точки в чат не тащим
  $text = (($text -split '\r?\n' | Where-Object {{ $_ -notmatch '^(Progress:.*|\s*\.+\s*|\s*)$' }}) -join "`n").Trim()
  @{{ ok = $true; exit = [int]$code; output = [string]$text; marker = '' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}} catch {{
  @{{ ok = $false; exit = -1; output = [string]$_; marker = 'ps_error' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}}
"#,
        psq(&res.display().to_string()),
        psq(&raw.display().to_string()),
        psq(&cmdline_full),
    )
}

/// Скрипт «открыть окно» (cleanup/memtest/оконное удаление): результат сразу.
/// wait=true — ждать процесс и вернуть его код выхода (тихое удаление).
fn inner_launch_script(res: &Path, exe: &str, args: &str, wait: bool) -> String {
    let wait_part = if wait { " -PassThru -Wait" } else { "" };
    let code_part = if wait {
        "\n  $code = if ($p) { [int]$p.ExitCode } else { -1 }"
    } else {
        "\n  $code = 0"
    };
    // пустой -ArgumentList передавал бы деинсталлятору пустой аргумент
    let start_line = if args.trim().is_empty() {
        format!("Start-Process -FilePath '{}'{}", psq(exe), wait_part)
    } else {
        format!(
            "Start-Process -FilePath '{}' -ArgumentList '{}'{}",
            psq(exe),
            psq(args),
            wait_part
        )
    };
    format!(
        r#"$ErrorActionPreference = 'Stop'
$res = '{}'
try {{
  $p = {start_line}
  {code_part}
  @{{ ok = $true; exit = $code; output = ''; marker = '' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}} catch {{
  @{{ ok = $false; exit = -1; output = [string]$_; marker = 'launch_failed' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}}
"#,
        psq(&res.display().to_string()),
    )
}

/// UWP: Remove-AppxPackage (без прав — текущий пользователь).
fn inner_uwp_script(res: &Path, key: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'Stop'
$res = '{}'
try {{
  Remove-AppxPackage -Package '{}' -ErrorAction Stop
  @{{ ok = $true; exit = 0; output = ''; marker = '' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}} catch {{
  @{{ ok = $false; exit = -1; output = [string]$_; marker = '' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}}
"#,
        psq(&res.display().to_string()),
        psq(key),
    )
}

/// winget для exe без QuietUninstallString: тихое удаление из каталога winget.
fn inner_winget_script(res: &Path, name: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'Continue'
$res = '{}'
try {{
  $out = & winget uninstall --name '{}' --exact --silent --disable-interactivity --accept-source-agreements 2>&1 | Out-String
  $code = $LASTEXITCODE
  @{{ ok = $true; exit = [int]$code; output = [string]$out; marker = '' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}} catch {{
  @{{ ok = $false; exit = -1; output = [string]$_; marker = 'winget_failed' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}}
"#,
        psq(&res.display().to_string()),
        psq(name),
    )
}

/// Внешняя обёртка UAC: подтверждён — внутренний скрипт сам напишет результат;
/// отклонён — пишем маркер uac_declined, чтобы poll не висел.
fn outer_elevate_script(inner: &Path, res: &Path) -> String {
    format!(
        r#"$inner = '{}'
$res = '{}'
try {{
  Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',$inner -ErrorAction Stop
}} catch {{
  @{{ ok = $false; exit = -2; output = [string]$_; marker = 'uac_declined' }} |
    ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 "$res"
}}
"#,
        psq(&inner.display().to_string()),
        psq(&res.display().to_string()),
    )
}

/// Скрипт обнаружения программ: реестр (3 ветки Uninstall) + UWP.
fn discovery_script(out: &Path, query: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$q = '{}'
$items = @()
foreach ($root in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall') {{
  foreach ($k in (Get-ChildItem $root -ErrorAction SilentlyContinue)) {{
    $p = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
    if ($p.DisplayName -and $p.UninstallString) {{
      $isMsi = ($p.UninstallString -match '(?i)msiexec') -and ($p.UninstallString -match '\{{[0-9A-Fa-f\-]{{36}}\}}')
      $items += [pscustomobject]@{{ name = [string]$p.DisplayName; kind = $(if ($isMsi) {{ 'msi' }} else {{ 'exe' }}); key = [string]$k.PSChildName; ustr = [string]$p.UninstallString; qstr = [string]$p.QuietUninstallString; machine = ($root -like 'HKLM:*') }}
    }}
  }}
}}
if ($q) {{
  $ql = $q.ToLower()
  $items = @($items | Where-Object {{ $_.name.ToLower().Contains($ql) }})
}}
foreach ($pk in (Get-AppxPackage -ErrorAction SilentlyContinue)) {{
  if ($q) {{
    $ql2 = $q.ToLower()
    if (-not $pk.Name.ToLower().Contains($ql2)) {{ continue }}
  }}
  $items += [pscustomobject]@{{ name = [string]$pk.Name; kind = 'uwp'; key = [string]$pk.PackageFullName; ustr = ''; qstr = ''; machine = $false }}
}}
@($items | Select-Object -First 40) | ConvertTo-Json -Depth 3 | Out-File -Encoding utf8 '{}'
"#,
        psq(query),
        psq(&out.display().to_string()),
    )
}

// ── Команды ──────────────────────────────────────────────────────────────────

/// Запустить whitelist-операцию обслуживания. Возвращает токен для maint_status.
#[tauri::command(async)]
pub async fn maint_run(app: AppHandle, op: String, drive: String) -> Result<MaintStart, String> {
    tokio::task::spawn_blocking(move || maint_run_blocking(&app, &op, &drive))
        .await
        .map_err(|e| trf!("задача обслуживания: {e}", "maintenance task: {e}"))?
}

fn maint_run_blocking(app: &AppHandle, op: &str, drive: &str) -> Result<MaintStart, String> {
    mlog(app, &format!("run: op={op} drive={drive}"));
    let (needs_admin, cmdline) = op_spec(op, drive).ok_or_else(|| {
        trf!(
            "неизвестная операция обслуживания «{op}»",
            "unknown maintenance operation “{op}”"
        )
    })?;

    let d = drive.trim().to_uppercase();
    if op_needs_drive(op) {
        if d.len() != 1 || !d.chars().all(|c| c.is_ascii_alphabetic()) {
            return Err(trf!(
                "некорректная буква диска «{drive}»",
                "invalid drive letter “{drive}”"
            ));
        }
        if !Path::new(&format!("{d}:\\")).exists() {
            return Err(trf!("диска {d} нет в системе", "drive {d} does not exist"));
        }
    }

    cleanup_old(app);
    let dir = work_dir(app);
    let token = new_token();
    let res = dir.join(format!("{token}.json"));
    let meta = MetaFile {
        op: op.to_string(),
        started_ms: now_ms(),
    };
    write_file(
        &dir.join(format!("{token}.meta.json")),
        &serde_json::to_string(&meta).unwrap_or_default(),
    )?;
    // свежий запуск не должен видеть старый результат
    let _ = std::fs::remove_file(&res);

    let launch_op = cmdline.starts_with("START:");
    let inner = if launch_op {
        let exe = cmdline.trim_start_matches("START:");
        inner_launch_script(&res, exe, "", false)
    } else {
        let raw = dir.join(format!("{token}.raw"));
        inner_async_script(&res, &raw, &cmdline)
    };
    let inner_path = dir.join(format!("{token}.inner.ps1"));
    write_file(&inner_path, &inner)?;

    if needs_admin {
        let outer_path = dir.join(format!("{token}.outer.ps1"));
        write_file(&outer_path, &outer_elevate_script(&inner_path, &res))?;
        Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&outer_path)
            .creation_flags(NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                trf!(
                    "не удалось запустить PowerShell (UAC-обёртка): {e}",
                    "failed to start PowerShell (UAC wrapper): {e}"
                )
            })?;
        mlog(app, &format!("run: {token} spawned elevated ({op})"));
    } else {
        Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&inner_path)
            .creation_flags(NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                trf!(
                    "не удалось запустить PowerShell: {e}",
                    "failed to start PowerShell: {e}"
                )
            })?;
        mlog(app, &format!("run: {token} spawned ({op})"));
    }

    spawn_watcher(app.clone(), token.clone(), op.to_string(), d.clone());
    Ok(MaintStart {
        token,
        mode: if launch_op {
            "launch".into()
        } else {
            "async".into()
        },
    })
}

/// Статус операции по токену. ok пересчитываем в Rust — скрипт про семантику
/// кодов выхода не знает.
#[tauri::command(async)]
pub async fn maint_status(app: AppHandle, token: String) -> Result<MaintStatus, String> {
    if !token_valid(&token) {
        return Err(tr!(
            "некорректный токен операции",
            "invalid operation token"
        ));
    }
    tokio::task::spawn_blocking(move || {
        let dir = work_dir(&app);
        let meta = read_meta(&dir, &token)
            .ok_or_else(|| tr!("операция не найдена", "operation not found"))?;
        let elapsed = (now_ms().saturating_sub(meta.started_ms) / 1000) as u64;
        match read_result(&dir, &token) {
            Some(res) => {
                let ok = res.ok && res.marker.is_empty() && op_ok(&meta.op, res.exit);
                let st = MaintStatus {
                    running: false,
                    done: true,
                    ok,
                    exit: res.exit,
                    output: res
                        .output
                        .chars()
                        .rev()
                        .take(4000)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect(),
                    marker: res.marker.clone(),
                    elapsed_sec: elapsed,
                    op: meta.op.clone(),
                };
                static LOGGED: Mutex<Vec<String>> = Mutex::new(Vec::new());
                let mut seen = LOGGED.lock().unwrap_or_else(|p| p.into_inner());
                if !seen.contains(&token) {
                    seen.push(token.clone());
                    mlog(
                        &app,
                        &format!(
                            "status: {token} done op={} ok={} exit={} marker={} elapsed={elapsed}s",
                            meta.op, st.ok, st.exit, st.marker
                        ),
                    );
                }
                Ok(st)
            }
            None => Ok(MaintStatus {
                running: true,
                done: false,
                ok: false,
                exit: 0,
                output: String::new(),
                marker: String::new(),
                elapsed_sec: elapsed,
                op: meta.op,
            }),
        }
    })
    .await
    .map_err(|e| trf!("задача статуса: {e}", "status task: {e}"))?
}

/// Программы, которые можно удалить: реестр (3 ветки Uninstall) + UWP.
#[tauri::command(async)]
pub async fn maint_apps_installed(app: AppHandle, query: String) -> Result<Vec<MaintApp>, String> {
    tokio::task::spawn_blocking(move || maint_apps_blocking(&app, &query))
        .await
        .map_err(|e| trf!("задача списка программ: {e}", "program list task: {e}"))?
}

fn maint_apps_blocking(app: &AppHandle, query: &str) -> Result<Vec<MaintApp>, String> {
    let q: String = query
        .trim()
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '"' | '\'' | '`' | '$' | '|' | ';' | '<' | '>' | '\n' | '\r'
            )
        })
        .take(80)
        .collect();
    mlog(app, &format!("apps: query={q:?}"));
    let dir = work_dir(app);
    let out = dir.join(format!("apps_{}.json", new_token()));
    let script_path = dir.join(format!("apps_{}.ps1", new_token()));
    write_file(&script_path, &discovery_script(&out, &q))?;
    run_ps_file(&script_path, DISCOVERY_TIMEOUT)?;
    let _ = std::fs::remove_file(&script_path);

    let text = read_utf8(&out).unwrap_or_default();
    let _ = std::fs::remove_file(&out);
    if text.is_empty() {
        mlog(app, "apps: пусто (совпадений нет)");
        return Ok(vec![]);
    }
    let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
        trf!(
            "не удалось разобрать список программ: {e}",
            "failed to parse the program list: {e}"
        )
    })?;
    let arr = match parsed {
        serde_json::Value::Array(a) => a,
        serde_json::Value::Object(_) => vec![parsed],
        _ => vec![],
    };
    let mut apps: Vec<MaintApp> = arr
        .into_iter()
        .filter_map(|v| serde_json::from_value::<MaintApp>(v).ok())
        .map(|mut a| {
            a.blocked = is_blocked(&a.name);
            a
        })
        .collect();
    apps.sort_by_key(|a| a.name.to_lowercase());
    apps.truncate(10);
    mlog(
        app,
        &format!(
            "apps: найдено {} (блок-лист {})",
            apps.len(),
            apps.iter().filter(|a| a.blocked).count()
        ),
    );
    Ok(apps)
}

/// Удалить программу выбранной стратегией. Возвращает токен (poll как у runShell).
#[allow(clippy::too_many_arguments)] // сигнатура команды = контракт фронта
#[tauri::command(async)]
pub async fn maint_uninstall(
    app: AppHandle,
    kind: String,
    key: String,
    name: String,
    ustr: String,
    qstr: String,
    machine: bool,
    mode: String,
) -> Result<MaintStart, String> {
    tokio::task::spawn_blocking(move || {
        maint_uninstall_blocking(&app, &kind, &key, &name, &ustr, &qstr, machine, &mode)
    })
    .await
    .map_err(|e| trf!("задача удаления: {e}", "uninstall task: {e}"))?
}

#[allow(clippy::too_many_arguments)]
fn maint_uninstall_blocking(
    app: &AppHandle,
    kind: &str,
    key: &str,
    name: &str,
    ustr: &str,
    qstr: &str,
    machine: bool,
    mode: &str,
) -> Result<MaintStart, String> {
    mlog(
        app,
        &format!("uninstall: name={name:?} kind={kind} mode={mode} machine={machine} key={key:?}"),
    );
    if is_blocked(name) {
        return Err(trf!(
            "«{name}» — системный компонент Windows, удалять его я не буду",
            "“{name}” is a Windows system component — I will not uninstall it"
        ));
    }
    if !name_valid(name) {
        return Err(tr!("некорректное имя программы", "invalid program name"));
    }
    if !matches!(kind, "msi" | "exe" | "uwp") || !matches!(mode, "quiet" | "window") {
        return Err(tr!(
            "некорректные параметры удаления",
            "invalid uninstall parameters"
        ));
    }

    let dir = work_dir(app);
    let token = new_token();
    let res = dir.join(format!("{token}.json"));
    let meta = MetaFile {
        op: "uninstall".to_string(),
        started_ms: now_ms(),
    };
    write_file(
        &dir.join(format!("{token}.meta.json")),
        &serde_json::to_string(&meta).unwrap_or_default(),
    )?;
    let _ = std::fs::remove_file(&res);

    let (inner, needs_admin): (String, bool) = match (kind, mode) {
        // MSI: тихое удаление по GUID, всегда с правами
        ("msi", "quiet") => {
            let guid = extract_guid(key)
                .or_else(|| extract_guid(ustr))
                .ok_or_else(|| {
                    tr!(
                        "не удалось определить GUID пакета MSI",
                        "could not determine the MSI package GUID"
                    )
                })?;
            (
                inner_async_script(
                    &res,
                    &dir.join(format!("{token}.raw")),
                    &format!("msiexec /x{guid} /qn"),
                ),
                true,
            )
        }
        // MSI без тихого режима — всё равно тихо нельзя, открываем msiexec UI
        ("msi", "window") => {
            let guid = extract_guid(key)
                .or_else(|| extract_guid(ustr))
                .ok_or_else(|| {
                    tr!(
                        "не удалось определить GUID пакета MSI",
                        "could not determine the MSI package GUID"
                    )
                })?;
            (
                inner_launch_script(
                    &res,
                    "msiexec.exe",
                    &format!("/x {{{guid}}}", guid = guid.to_uppercase()),
                    false,
                ),
                false,
            )
        }
        // UWP: Remove-AppxPackage у текущего пользователя
        ("uwp", _) => {
            if key.is_empty()
                || !key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            {
                return Err(tr!("некорректное имя пакета", "invalid package name"));
            }
            (inner_uwp_script(&res, key), false)
        }
        // exe: тихо — QuietUninstallString или winget; окно — UninstallString как есть
        ("exe", "window") => {
            let (exe, args) = split_cmdline(ustr).ok_or_else(|| {
                tr!(
                    "строка деинсталлятора пуста",
                    "the uninstaller command line is empty"
                )
            })?;
            mlog(app, &format!("uninstall: window exe={exe:?} args={args:?}"));
            (inner_launch_script(&res, &exe, &args, false), false)
        }
        ("exe", "quiet") => {
            if !qstr.trim().is_empty() {
                let (exe, args) = split_cmdline(qstr).ok_or_else(|| {
                    tr!(
                        "строка тихого удаления пуста",
                        "the quiet uninstall command line is empty"
                    )
                })?;
                mlog(
                    app,
                    &format!("uninstall: quiet qstr exe={exe:?} args={args:?}"),
                );
                (inner_launch_script(&res, &exe, &args, true), machine)
            } else {
                (inner_winget_script(&res, name), false)
            }
        }
        _ => {
            return Err(tr!(
                "некорректные параметры удаления",
                "invalid uninstall parameters"
            ));
        }
    };

    let inner_path = dir.join(format!("{token}.inner.ps1"));
    write_file(&inner_path, &inner)?;
    if needs_admin {
        let outer_path = dir.join(format!("{token}.outer.ps1"));
        write_file(&outer_path, &outer_elevate_script(&inner_path, &res))?;
        Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&outer_path)
            .creation_flags(NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                trf!(
                    "не удалось запустить PowerShell (UAC-обёртка): {e}",
                    "failed to start PowerShell (UAC wrapper): {e}"
                )
            })?;
        mlog(app, &format!("uninstall: {token} spawned elevated"));
    } else {
        Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&inner_path)
            .creation_flags(NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                trf!(
                    "не удалось запустить PowerShell: {e}",
                    "failed to start PowerShell: {e}"
                )
            })?;
        mlog(app, &format!("uninstall: {token} spawned"));
    }

    spawn_watcher(
        app.clone(),
        token.clone(),
        "uninstall".into(),
        String::new(),
    );
    Ok(MaintStart {
        token,
        mode: mode.into(),
    })
}

/// Открыть системный список «Приложения» — fallback, когда программу не нашли.
#[tauri::command]
pub fn maint_open_apps_page() -> Result<(), String> {
    Command::new("explorer")
        .arg("ms-settings:appsfeatures")
        .spawn()
        .map(|_| ())
        .map_err(|e| {
            trf!(
                "не удалось открыть список программ: {e}",
                "failed to open the programs list: {e}"
            )
        })
}

/// GUID из строки вида `MsiExec.exe /I{AC76BA86-...}`.
fn extract_guid(s: &str) -> Option<String> {
    let start = s.find('{')?;
    let end = s[start..].find('}')? + start;
    let guid = &s[start + 1..end];
    if guid.len() == 36 && guid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        Some(guid.to_string())
    } else {
        None
    }
}

// ── Тесты ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn op_catalog_is_validated() {
        assert!(op_spec("disk_scan", "C").is_some());
        assert!(op_spec("disk_fix", "d").is_some());
        assert!(op_spec("sfc", "").is_some());
        assert!(op_spec("dism", "").is_some());
        assert!(op_spec("defrag", "D").is_some());
        assert!(op_spec("cleanup", "").is_some());
        assert!(op_spec("memtest", "").is_some());
        // неизвестное/подделанное op не проходит
        assert!(op_spec("format_c", "").is_none());
        assert!(op_spec("", "").is_none());
        assert!(op_spec("del /s /q", "").is_none());
        //cleanup/memtest — окна, без прав
        assert!(!op_spec("cleanup", "").unwrap().0);
        assert!(!op_spec("memtest", "").unwrap().0);
        // fix/scan — с правами
        assert!(op_spec("disk_scan", "C").unwrap().0);
        assert!(op_spec("disk_fix", "C").unwrap().0);
    }

    #[test]
    fn drive_validation() {
        assert!(op_needs_drive("disk_scan"));
        assert!(!op_needs_drive("sfc"));
        // валидация буквы идёт через фильтр: одна латинская буква
        for ok in ["C", "d", "z"] {
            let u = ok.to_uppercase();
            assert!(u.len() == 1 && u.chars().all(|c| c.is_ascii_alphabetic()));
        }
        for bad in ["CC", "1", "", "ц", "C:", "; del"] {
            let u = bad.to_uppercase();
            assert!(
                !(u.len() == 1 && u.chars().all(|c| c.is_ascii_alphabetic())),
                "{bad:?} не должен проходить"
            );
        }
    }

    #[test]
    fn exit_codes_are_honest() {
        assert!(op_ok("disk_scan", 0) && op_ok("disk_scan", 2));
        // scan с exit 3 — «найдены ошибки, /f не указан»: валидный итог,
        // вердикт («есть ошибки») формирует фронт по тексту вывода
        assert!(op_ok("disk_scan", 3));
        assert!(op_ok("disk_fix", 1));
        assert!(!op_ok("disk_fix", 3)); // fix: ошибки НЕ исправлены — провал
        assert!(!op_ok("sfc", 1));
        assert!(op_ok("sfc", 0));
        assert!(op_ok("uninstall", 0));
        assert!(!op_ok("uninstall", 1602));
    }

    #[test]
    fn cmdline_split_variants() {
        assert_eq!(
            split_cmdline(r#""C:\Program Files\App\un.exe" /S /quiet"#),
            Some(("C:\\Program Files\\App\\un.exe".into(), "/S /quiet".into()))
        );
        assert_eq!(
            split_cmdline("C:\\Tools\\uninst.exe"),
            Some(("C:\\Tools\\uninst.exe".into(), String::new()))
        );
        assert_eq!(
            split_cmdline("rundll32.exe shell32.dll,Control_RunDLL appwiz.cpl"),
            Some((
                "rundll32.exe".into(),
                "shell32.dll,Control_RunDLL appwiz.cpl".into()
            ))
        );
        assert_eq!(split_cmdline(""), None);
        assert_eq!(split_cmdline("\""), None);
    }

    #[test]
    fn names_and_blocklist() {
        assert!(is_blocked("Microsoft Edge WebView2 Runtime"));
        assert!(is_blocked("Microsoft Visual C++ 2015 Redistributable"));
        assert!(is_blocked("Драйвер NVIDIA"));
        assert!(!is_blocked("Skype"));
        assert!(!is_blocked("МойБраузер"));
        // «webview» совпадение не должно ловить произвольные имена — только точные подстроки
        assert!(!is_blocked("MyOwnApp"));
        assert!(name_valid("Скайп 8"));
        assert!(!name_valid("skype\" | calc"));
        assert!(!name_valid(""));
        assert!(!name_valid(&"x".repeat(300)));
    }

    #[test]
    fn guid_extraction() {
        assert_eq!(
            extract_guid(r#"MsiExec.exe /I{AC76BA86-7AD7-1033-7B44-AC0F074E4100}"#),
            Some("AC76BA86-7AD7-1033-7B44-AC0F074E4100".into())
        );
        assert_eq!(extract_guid("{123}"), None); // не 36
        assert_eq!(extract_guid("no braces"), None);
    }

    #[test]
    fn token_rules() {
        assert!(token_valid("1731234567890_0"));
        assert!(!token_valid("../secret"));
        assert!(!token_valid(""));
        assert!(!token_valid(&"a".repeat(50)));
    }

    #[test]
    fn scripts_embed_paths_safely() {
        // апострофы в путях экранируются для PS
        let res = Path::new("C:\\Users\\O'Brien\\AppData\\t.json");
        let s = inner_launch_script(res, "cleanmgr.exe", "", false);
        assert!(s.contains("O''Brien"));
        assert!(s.contains("cleanmgr.exe"));
        let s2 = outer_elevate_script(Path::new("C:\\a b\\x.ps1"), res);
        assert!(s2.contains("-Verb RunAs"));
        assert!(s2.contains("uac_declined"));
    }

    #[test]
    fn raw_path_is_interpolated_into_cmdline() {
        // кейс приёмки 15.11.2026: `> "$raw"` внутри cmd не разворачивал
        // PS-переменную — путь должен попасть в cmd-строку литералом
        let res = Path::new("C:\\d\\t.json");
        let raw = Path::new("C:\\d\\t.raw");
        let s = inner_async_script(res, raw, "chkdsk D: /scan");
        assert!(s.contains("chkdsk D: /scan > \"C:\\d\\t.raw\" 2>&1"));
        assert!(!s.contains("> \"$raw\""));
        // прогресс chkdsk фильтруется до отправки в чат
        assert!(s.contains("Progress:"));
        // echo Y для занятого тома не потерялся
        let s2 = inner_async_script(res, raw, "echo Y|chkdsk C: /F");
        assert!(s2.contains("echo Y|chkdsk C: /F > "));
    }
}
