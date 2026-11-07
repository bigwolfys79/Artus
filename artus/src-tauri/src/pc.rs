use serde::Serialize;

use crate::util::{open_in_shell, ps, CreationFlags};
use crate::{tr, trf};

#[derive(Serialize)]
pub struct ProcessInfo {
    pub name: String,
    pub pid: u32,
    pub mem_kb: u64,
}

#[derive(Serialize)]
pub struct SystemInfo {
    pub cpu_load: Option<f64>,
    pub mem_total_gb: Option<f64>,
    pub mem_free_gb: Option<f64>,
    pub battery_percent: Option<u32>,
    pub battery_charging: Option<bool>,
    pub user: String,
    pub computer: String,
}

/// Диск: буква, объём и свободное место в ГБ (этап 22).
#[derive(Serialize)]
pub struct DiskInfo {
    pub drive: String,
    pub total_gb: f64,
    pub free_gb: f64,
}

/// Только системные программы с известными именами — без запуска вслепую.
pub fn open_app_known(name: &str) -> Result<String, String> {
    let known: &[(&str, &str)] = &[
        ("калькулятор", "calc.exe"),
        ("блокнот", "notepad.exe"),
        ("пейнт", "mspaint.exe"),
        ("paint", "mspaint.exe"),
        ("проводник", "explorer.exe"),
        ("диспетчер задач", "taskmgr.exe"),
        ("календарь", "wab.exe"),
        ("терминал", "wt.exe"),
        ("cmd", "cmd.exe"),
    ];
    for (ru, exe) in known {
        if name.eq_ignore_ascii_case(ru) {
            open_in_shell(exe)?;
            return Ok(trf!("Открываю {ru}", "Opening {ru}"));
        }
    }
    Err(trf!("неизвестная системная программа «{name}»", "unknown system program “{name}”"))
}

#[tauri::command(async)]
pub fn open_app(name: &str) -> Result<String, String> {
    if let Ok(msg) = open_app_known(name) {
        return Ok(msg);
    }
    open_in_shell(name)
        .map_err(|_| trf!("не удалось найти приложение «{name}»", "could not find the app “{name}”"))?;
    Ok(trf!("Открываю {name}", "Opening {name}"))
}

#[tauri::command(async)]
pub fn web_search(query: &str) -> Result<String, String> {
    let encoded = utf8_percent(query);
    open_in_shell(&format!("https://duckduckgo.com/?q={encoded}"))?;
    Ok(trf!("Ищу: {query}", "Searching: {query}"))
}

pub fn utf8_percent(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[tauri::command(async)]
pub async fn volume(action: String) -> Result<String, String> {
    // PowerShell-вызов ~0.5 с — в spawn_blocking, как в phone.rs:
    // синхронное тело держало бы воркера tokio-рантайма
    tokio::task::spawn_blocking(move || volume_blocking(&action))
        .await
        .map_err(|e| trf!("задача громкости: {e}", "volume task: {e}"))?
}

fn volume_blocking(action: &str) -> Result<String, String> {
    // 174 = Volume Down, 175 = Volume Up, 173 = Mute toggle
    let key = match action {
        "up" => 175,
        "down" => 174,
        "mute" => 173,
        _ => return Err(tr!("неизвестное действие громкости", "unknown volume action")),
    };
    ps(&format!(
        "(New-Object -ComObject WScript.Shell).SendKeys([char]{key})"
    ))?;
    Ok(match action {
        "up" => tr!("Громче", "Louder"),
        "down" => tr!("Тише", "Quieter"),
        _ => tr!("Переключил звук", "Sound toggled"),
    })
}

/// Медиа-клавиши плееру в фокусе: пробел — пауза/продолжить,
/// стрелки — перемотка (шаг стрелки ≈ 5 секунд у YouTube и Twitch).
/// Клавиши получит то окно, что сейчас в фокусе — сам АРТУС ничего не ищет.
#[tauri::command(async)]
pub async fn media_key(action: String, count: u32) -> Result<String, String> {
    // до 240 клавиш с sleep'ами — заведомо блокирующий путь
    tokio::task::spawn_blocking(move || media_key_blocking(&action, count))
        .await
        .map_err(|e| trf!("задача медиа-клавиш: {e}", "media key task: {e}"))?
}

fn media_key_blocking(action: &str, count: u32) -> Result<String, String> {
    let (key, label): (String, String) = match action {
        "pause" | "resume" => (" ".to_string(), if action == "pause" { tr!("Пауза", "Paused") } else { tr!("Продолжаю", "Resuming") }),
        "forward" => ("{RIGHT}".to_string(), tr!("Мотаю вперёд", "Skipping forward")),
        "back" => ("{LEFT}".to_string(), tr!("Мотаю назад", "Skipping back")),
        // Esc для «выйди из полного экрана» без BiDi (fallback браузера)
        "esc" => ("{ESC}".to_string(), tr!("Вышла из полного экрана", "Exited full screen")),
        // F11 — полноэкранный режим САМОГО браузера: обрабатывается оболочкой,
        // а не страницей — расширения и фокус внутри страницы не перехватят.
        // Страничная «f» (хоткей YouTube) ненадёжна: обрабатчики страниц
        // могут перематывать видео вместо фулскрина.
        "f11" => ("{F11}".to_string(), tr!("Полноэкранный режим браузера", "Browser full-screen mode")),
        // хоткеи плеера настоящими виртуальными клавишами (SendKeys):
        // unicode-ввод (VK_PACKET) браузеры понимают хуже — «f» могла не
        // дойти до обработчика YouTube
        "f" | "fullscreen" => ("f".to_string(), tr!("Разворачиваю видео на весь экран", "Making the video full screen")),
        "m" => ("m".to_string(), tr!("Звук видео", "Video sound")),
        "k" => ("k".to_string(), tr!("Пауза/продолжить", "Play/pause")),
        _ => return Err(tr!("неизвестное медиа-действие", "unknown media action")),
    };
    // 240 стрелок × 5 с = 20 минут максимум: «промотай на 20 минут» — валидный запрос
    let count = count.clamp(1, 240);
    let seq = if key.starts_with('{') {
        // Синтаксис SendKeys: число повторов ВНУТРИ скобок — «{RIGHT 8}».
        // «{RIGHT} 8» означало бы стрелку ПЛЮС набранную цифру «8»: YouTube
        // воспринимает цифру как «прыжок на 80% ролика» — отсюда скачки
        // «перемотал на 40 минут» при просьбе «на 40 секунд».
        let inner = key
            .trim_start_matches('{')
            .trim_end_matches('}');
        format!("{{{inner} {count}}}")
    } else {
        key.repeat(count as usize)
    };
    ps(&format!(
        "(New-Object -ComObject WScript.Shell).SendKeys('{seq}')"
    ))?;
    Ok(match action {
        "forward" | "back" => {
            let secs = count * 5;
            trf!("{label} на {secs} секунд", "{label} for {secs} seconds")
        }
        _ => label,
    })
}

// Точная громкость через Core Audio (IAudioEndpointVolume) — C#-интероп,
// компилируется PowerShell'ом на каждый вызов (~0.5 с; команды async —
// блокируют пул потоков, а не главный поток UI).
const VOL_CS: &str = r#"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorCom { }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
}
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int Item(int index, out IMMDevice device);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, out IAudioEndpointVolume iface);
}
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int GetChannelCount(out uint channels);
    [PreserveSig] int SetMasterVolumeLevel(float level, Guid ctx);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, Guid ctx);
    [PreserveSig] int GetMasterVolumeLevel(out float level);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetMute(bool mute, Guid ctx);
    [PreserveSig] int GetMute(out bool mute);
}
public class Vol {
    public static double Get() {
        var en = (IMMDeviceEnumerator)(object)new MMDeviceEnumeratorCom();
        IMMDevice dev;
        en.GetDefaultAudioEndpoint(0, 0, out dev);
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        IAudioEndpointVolume v;
        dev.Activate(ref iid, 1, IntPtr.Zero, out v);
        float l; v.GetMasterVolumeLevelScalar(out l);
        return Math.Round(l * 100.0);
    }
    public static void Set(double p) {
        var en = (IMMDeviceEnumerator)(object)new MMDeviceEnumeratorCom();
        IMMDevice dev;
        en.GetDefaultAudioEndpoint(0, 0, out dev);
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        IAudioEndpointVolume v;
        dev.Activate(ref iid, 1, IntPtr.Zero, out v);
        v.SetMasterVolumeLevelScalar((float)(p / 100.0), Guid.Empty);
    }
}
"@
"#;

/// Текущая громкость основного устройства вывода, 0–100.
#[tauri::command(async)]
pub async fn volume_get() -> Result<u32, String> {
    // VOL_CS компилируется PowerShell'ом (~0.5 с) на каждый вызов
    tokio::task::spawn_blocking(volume_get_blocking)
        .await
        .map_err(|e| trf!("задача громкости: {e}", "volume task: {e}"))?
}

fn volume_get_blocking() -> Result<u32, String> {
    let out = ps(&format!("{VOL_CS}[Vol]::Get()"))?;
    out.parse::<f64>()
        .map(|v| v.round() as u32)
        .map_err(|_| trf!("не удалось прочитать громкость: {out:?}", "failed to read the volume: {out:?}"))
}

/// Установить громкость точно (0–100).
#[tauri::command(async)]
pub async fn volume_set(level: u32) -> Result<String, String> {
    tokio::task::spawn_blocking(move || volume_set_blocking(level))
        .await
        .map_err(|e| trf!("задача громкости: {e}", "volume task: {e}"))?
}

fn volume_set_blocking(level: u32) -> Result<String, String> {
    let level = level.clamp(0, 100);
    ps(&format!("{VOL_CS}[Vol]::Set({level})"))?;
    Ok(trf!("Громкость: {level}%", "Volume: {level}%"))
}

/// Изменить громкость относительно текущей (−100..100).
#[tauri::command(async)]
pub async fn volume_delta(delta: i32) -> Result<String, String> {
    tokio::task::spawn_blocking(move || volume_delta_blocking(delta))
        .await
        .map_err(|e| trf!("задача громкости: {e}", "volume task: {e}"))?
}

fn volume_delta_blocking(delta: i32) -> Result<String, String> {
    let cur = volume_get_blocking()? as i32;
    let target = (cur + delta).clamp(0, 100);
    volume_set_blocking(target as u32)?;
    Ok(trf!("Громкость {cur}% → {target}%", "Volume {cur}% → {target}%"))
}

#[tauri::command(async)]
pub async fn brightness(level: u32) -> Result<String, String> {
    tokio::task::spawn_blocking(move || brightness_blocking(level))
        .await
        .map_err(|e| trf!("задача яркости: {e}", "brightness task: {e}"))?
}

fn brightness_blocking(level: u32) -> Result<String, String> {
    let level = level.clamp(0, 100);
    ps(&format!(
        "(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1,{level})"
    ))?;
    Ok(trf!("Яркость: {level}%", "Brightness: {level}%"))
}

/// Снимок основного экрана в PNG (этапы 1/15): возвращает путь к файлу.
fn capture_png(app: &tauri::AppHandle) -> Result<String, String> {
    let dir = crate::util::data_dir(app).join("screenshots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir
        .join(format!("shot_{}.png", chrono_like_now()))
        .to_string_lossy()
        .replace('\\', "/");
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; \
         $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; \
         $bmp=New-Object Drawing.Bitmap $b.Width,$b.Height; \
         $g=[Drawing.Graphics]::FromImage($bmp); \
         $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); \
         $bmp.Save('{}',[Drawing.Imaging.ImageFormat]::Png); \
         Write-Output ok",
        // PowerShell-строка в одинарных кавычках: ' экранируется удвоением —
        // иначе путь вроде C:\Users\O'Brien\... разорвёт скрипт
        path.replace('\'', "''")
    );
    ps(&script)?;
    Ok(path)
}

#[tauri::command(async)]
pub fn screenshot(app: tauri::AppHandle) -> Result<String, String> {
    capture_png(&app)
}

/// Распознать текст на экране (этап 15): скриншот → Windows.Media.Ocr
/// (WinRT из PowerShell 5.1), полностью офлайн, без новых зависимостей.
/// Языки: ru → en-US → языки профиля. Пустой текст = на экране нет текста
/// (картинка/видео) — фронт отвечает честно.
#[tauri::command(async)]
pub async fn ocr_screen(app: tauri::AppHandle) -> Result<String, String> {
    // скриншот + OCR — два PowerShell-процесса подряд: spawn_blocking
    tokio::task::spawn_blocking(move || {
        let path = capture_png(&app)?;
        ocr_file(&path)
    })
    .await
    .map_err(|e| trf!("задача OCR: {e}", "OCR task: {e}"))?
}

/// OCR экрана с координатами слов (этап 27: клик по надписи).
#[tauri::command(async)]
pub async fn ocr_screen_words(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let path = capture_png(&app)?;
        ocr_file_words(&path)
    })
    .await
    .map_err(|e| trf!("задача OCR: {e}", "OCR task: {e}"))?
}

/// OCR произвольного файла-картинки (этап 26: RAG по сканам/скриншотам).
pub(crate) fn ocr_file(path: &str) -> Result<String, String> {
    ps(&ocr_script(path, false))
}

/// OCR с координатами слов (этап 27: клик по надписи): JSON [{t,x,y,w,h}].
pub(crate) fn ocr_file_words(path: &str) -> Result<serde_json::Value, String> {
    let raw = ps(&ocr_script(path, true))?;
    if raw.trim().is_empty() {
        return Ok(serde_json::json!([]));
    }
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| trf!("ошибка разбора OCR: {e}", "OCR parse error: {e}"))?;
    Ok(match v {
        serde_json::Value::Array(a) => serde_json::Value::Array(a),
        obj => serde_json::json!([obj]), // одно слово → объект, не массив
    })
}

/// Общий префикс OCR-скрипта до результата; {PATH} заменяется на путь.
/// ВАЖНО: бэктик в "IAsyncOperation`1" маскируется кавычками — собираем
/// имя типа через [char]96, иначе Where-Object пуст.
const OCR_PRELUDE: &str = r#"
Add-Type -AssemblyName System.Runtime.WindowsRuntime;
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime];
$null=[Windows.Globalization.Language,Windows.Foundation,ContentType=WindowsRuntime];
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime];
$null=[Windows.Storage.StorageFile,Windows.Foundation,ContentType=WindowsRuntime];
$at=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0];
function Await($op,$t) { $m=$at.MakeGenericMethod($t); $tk=$m.Invoke($null,@($op)); $tk.Wait(-1) | Out-Null; $tk.Result }
$eng=$null;
foreach($tag in @('ru','en-US')) { $eng=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language($tag))); if($eng) { break } }
if(-not $eng) { $eng=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if(-not $eng) { Write-Error 'OCR-движок недоступен: нет языковых пакетов OCR'; exit 1 }
$f=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('{PATH}')) ([Windows.Storage.StorageFile]);
$st=Await ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);
$dc=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($st)) ([Windows.Graphics.Imaging.BitmapDecoder]);
$bm=Await ($dc.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]);
$r=Await ($eng.RecognizeAsync($bm)) ([Windows.Media.Ocr.OcrResult]);
"#;

const OCR_OUT_TEXT: &str = "Write-Output $r.Text";

const OCR_OUT_WORDS: &str = r#"
$out=@();
foreach($ln in $r.Lines){ foreach($wd in $ln.Words){ $b=$wd.BoundingRect; $out += [pscustomobject]@{ t=$wd.Text; x=[int]$b.X; y=[int]$b.Y; w=[int]$b.Width; h=[int]$b.Height } } }
$out | ConvertTo-Json -Compress"#;

fn ocr_script(path: &str, words: bool) -> String {
    let escaped = path.replace('/', "\\").replace('\'', "''");
    let mut s = OCR_PRELUDE.replacen("{PATH}", &escaped, 1);
    s.push_str(if words { OCR_OUT_WORDS } else { OCR_OUT_TEXT });
    s
}

#[cfg(test)]
mod tests {
    #[test]
    fn ocr_file_test() {
        // Проверяется вручную на машине разработки: ocr_screen() → ocr_file()
        // на реальном скриншоте; в CI OCR-движка может не быть.
    }
}

fn chrono_like_now() -> String {
    // Простой таймштамп без внешних крейтов: миллисекунды с эпохи —
    // два скриншота в одну секунду молча перезаписывали друг друга.
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    ms.to_string()
}

#[tauri::command(async)]
pub async fn list_processes() -> Result<Vec<ProcessInfo>, String> {
    // tasklist на нагруженной машине — секунды: spawn_blocking
    tokio::task::spawn_blocking(list_processes_blocking)
        .await
        .map_err(|e| trf!("задача списка процессов: {e}", "process list task: {e}"))?
}

fn list_processes_blocking() -> Result<Vec<ProcessInfo>, String> {
    let out = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH"])
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut result = Vec::new();
    for line in text.lines() {
        let parts: Vec<String> = parse_csv_line(line);
        if parts.len() >= 5 {
            let pid = parts[1].trim().parse().unwrap_or(0);
            let mem: String = parts[4]
                .trim()
                .trim_end_matches(" K")
                .replace(' ', "")
                .replace(',', "");
            let mem_kb = mem.parse().unwrap_or(0);
            if pid > 0 {
                result.push(ProcessInfo {
                    name: parts[0].trim().to_string(),
                    pid,
                    mem_kb,
                });
            }
        }
    }
    Ok(result)
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in line.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => {
                parts.push(std::mem::take(&mut cur));
            }
            _ => cur.push(ch),
        }
    }
    parts.push(cur);
    parts
}

#[tauri::command(async)]
pub fn kill_process(target: &str) -> Result<String, String> {
    // По PID или по имени.
    if let Ok(pid) = target.parse::<u32>() {
        let out = std::process::Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| e.to_string())?;
        return if out.status.success() {
            Ok(trf!("Процесс {pid} завершён", "Process {pid} terminated"))
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        };
    }
    let name = if target.contains('.') {
        target.to_string()
    } else {
        format!("{target}.exe")
    };
    let out = std::process::Command::new("taskkill")
        .args(["/F", "/IM", &name])
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(trf!("Процесс {name} завершён", "Process {name} terminated"))
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(trf!(
            "не удалось завершить {name}: {stderr}",
            "failed to terminate {name}: {stderr}"
        ))
    }
}

#[tauri::command(async)]
pub fn power_action(action: &str, confirmed: bool, delay_secs: Option<u64>) -> Result<String, String> {
    if !confirmed {
        return Err("ТРЕБУЕТСЯ_ПОДТВЕРЖДЕНИЕ".into());
    }
    // Отложенное выключение/перезагрузка (этап 22): нативный `shutdown /t N`.
    // Отмена любой запланированной — нативная: action "abort" (`shutdown /a`).
    // Ядро (brain.ts) вызывает без delay_secs → прежние 10 секунд.
    let delay = delay_secs.unwrap_or(10).clamp(1, 86_400);
    let delayed = delay_secs.is_some();
    match action {
        "sleep" => {
            // rundll32 powrprof.dll,SetSuspendState при включённой гибернации
            // уводит в гибернацию, а не в сон: вызываем API напрямую с
            // Hibernate=false через PowerShell P/Invoke.
            let script = "Add-Type -Namespace Win32 -Name ArtusPower -MemberDefinition '[DllImport(\"powrprof.dll\")] public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);'; [Win32.ArtusPower]::SetSuspendState($false, $false, $false) | Out-Null";
            let spawn_sleep = || {
                std::process::Command::new("powershell")
                    .args(["-NoProfile", "-NonInteractive", "-Command", script])
                    .creation_flags(0x08000000)
                    .spawn()
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            };
            if delayed && delay > 0 {
                // отложенный сон: ждём в фоновом потоке, не блокируя ответ
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(delay));
                    let _ = std::process::Command::new("powershell")
                        .args(["-NoProfile", "-NonInteractive", "-Command", script])
                        .creation_flags(0x08000000)
                        .spawn();
                });
                Ok(trf!("Уйду в спящий режим через {delay} с", "Going to sleep in {delay} s"))
            } else {
                spawn_sleep()?;
                Ok(tr!("Уходлю в спящий режим", "Going to sleep"))
            }
        }
        "lock" => {
            let lock_now = || {
                std::process::Command::new("rundll32")
                    .args(["user32.dll,LockWorkStation"])
                    .spawn()
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            };
            if delayed && delay > 0 {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(delay));
                    let _ = std::process::Command::new("rundll32")
                        .args(["user32.dll,LockWorkStation"])
                        .spawn();
                });
                Ok(trf!("Экран заблокируется через {delay} с", "The screen will lock in {delay} s"))
            } else {
                lock_now()?;
                Ok(tr!("Экран заблокирован", "Screen locked"))
            }
        }
        "shutdown" => {
            std::process::Command::new("shutdown")
                .args(["/s", "/t", &delay.to_string()])
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(if delayed {
                trf!("Выключение запланировано через {delay} с", "Shutdown scheduled in {delay} s")
            } else {
                tr!("Компьютер выключится через 10 секунд", "The computer will shut down in 10 seconds")
            })
        }
        "restart" => {
            std::process::Command::new("shutdown")
                .args(["/r", "/t", &delay.to_string()])
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(if delayed {
                trf!("Перезагрузка запланирована через {delay} с", "Restart scheduled in {delay} s")
            } else {
                tr!("Перезагрузка через 10 секунд", "Restarting in 10 seconds")
            })
        }
        "abort" => {
            std::process::Command::new("shutdown")
                .args(["/a"])
                .creation_flags(0x08000000)
                .output()
                .map_err(|e| e.to_string())?;
            Ok(tr!("Выключение отменено", "Shutdown cancelled"))
        }
        _ => Err(tr!("неизвестное действие питания", "unknown power action")),
    }
}

#[tauri::command(async)]
pub fn system_info() -> Result<SystemInfo, String> {
    let script = "\
$cpu=(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; \
$os=Get-CimInstance Win32_OperatingSystem; \
$batt=Get-CimInstance Win32_Battery | Select-Object -First 1; \
[pscustomobject]@{cpu=$cpu; memTotal=$os.TotalVisibleMemorySize; memFree=$os.FreePhysicalMemory; \
batt=$batt.EstimatedChargeRemaining; battStatus=$batt.BatteryStatus; \
user=$env:USERNAME; computer=$env:COMPUTERNAME} | ConvertTo-Json -Compress";
    let raw = ps(script)?;
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| trf!("ошибка разбора: {e}", "parse error: {e}"))?;
    let f = |k: &str| v.get(k).and_then(|x| x.as_f64());
    Ok(SystemInfo {
        cpu_load: f("cpu"),
        mem_total_gb: f("memTotal").map(|m| (m / 1048576.0 * 10.0).round() / 10.0),
        mem_free_gb: f("memFree").map(|m| (m / 1048576.0 * 10.0).round() / 10.0),
        battery_percent: f("batt").and_then(|b| Some(b as u32)),
        battery_charging: v
            .get("battStatus")
            .and_then(|s| s.as_i64())
            .map(|s| matches!(s, 2 | 6..=9)),
        user: v
            .get("user")
            .and_then(|x| x.as_str())
            .unwrap_or("?")
            .to_string(),
        computer: v
            .get("computer")
            .and_then(|x| x.as_str())
            .unwrap_or("?")
            .to_string(),
    })
}

/// Физические диски (DriveType=3): буква, объём, свободно (этап 22).
#[tauri::command(async)]
pub fn sys_disk() -> Result<Vec<DiskInfo>, String> {
    let script = "\
Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | \
ForEach-Object { [pscustomobject]@{ drive=$_.DeviceID; total=$_.Size; free=$_.FreeSpace } } | \
ConvertTo-Json -Compress";
    let raw = ps(script)?;
    // один диск → JSON-объект, не массив — нормализуем
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| trf!("ошибка разбора: {e}", "parse error: {e}"))?;
    let arr = match v {
        serde_json::Value::Array(a) => a,
        obj => vec![obj],
    };
    let mut out = Vec::new();
    for item in arr {
        let gb = |k: &str| {
            item.get(k)
                .and_then(|x| x.as_f64())
                .map(|b| (b / 1073741824.0 * 10.0).round() / 10.0)
        };
        let drive = item
            .get("drive")
            .and_then(|x| x.as_str())
            .unwrap_or("?")
            .to_string();
        if let (Some(total), Some(free)) = (gb("total"), gb("free")) {
            if total > 0.0 {
                out.push(DiskInfo { drive, total_gb: total, free_gb: free });
            }
        }
    }
    if out.is_empty() {
        return Err(tr!("диски не найдены", "no drives found"));
    }
    Ok(out)
}

/// Температура ACPI-зоны в °C (этап 22). На многих десктопах датчик платформа
/// не отдаёт — тогда честный None (не выдумываем значение).
#[tauri::command(async)]
pub fn sys_temp() -> Result<Option<f64>, String> {
    let script = "\
$t=Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | \
Select-Object -First 1 -ExpandProperty CurrentTemperature; if ($null -eq $t) { '' } else { $t }";
    let raw = match ps(script) {
        Ok(r) => r.trim().to_string(),
        // класс/namespace не поддерживается или PowerShell упал — датчика нет
        Err(_) => return Ok(None),
    };
    if raw.is_empty() {
        return Ok(None);
    }
    let tenths_kelvin: f64 = raw.parse().map_err(|e| trf!("показание датчика: {e}", "sensor reading: {e}"))?;
    let c = tenths_kelvin / 10.0 - 273.15;
    // правдоподобность: датчики иногда отдают мусор (0.1 K или 300 °C)
    if (10.0..=110.0).contains(&c) {
        Ok(Some((c * 10.0).round() / 10.0))
    } else {
        Ok(None)
    }
}
