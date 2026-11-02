use base64::Engine;
use serde::Serialize;

use crate::{tr, trf};
use crate::util::{adb, adb_shell_quote, data_dir, CreationFlags};

#[derive(Serialize)]
pub struct PhoneStatus {
    pub connected: bool,
    pub serial: String,
    pub model: String,
    pub battery_level: Option<u32>,
    pub charging: Option<bool>,
}

/// adb-вызовы (секунды) — не в async-контексте: уводим в блокирующий поток.
#[tauri::command]
pub async fn phone_status(serial: Option<String>) -> Result<PhoneStatus, String> {
    tokio::task::spawn_blocking(move || phone_status_blocking(serial.as_deref()))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn phone_status_blocking(s: Option<&str>) -> Result<PhoneStatus, String> {
    let devices = adb(&["devices"], None)?;
    let mut status = PhoneStatus {
        connected: false,
        serial: String::new(),
        model: String::new(),
        battery_level: None,
        charging: None,
    };
    for line in devices.lines().skip(1) {
        let mut parts = line.split_whitespace();
        if let (Some(dev), Some(state)) = (parts.next(), parts.next()) {
            if state == "device" && (s.is_none() || s == Some(dev)) {
                status.connected = true;
                status.serial = dev.to_string();
                break;
            }
        }
    }
    if !status.connected {
        return Ok(status);
    }
    if let Ok(m) = adb(&["shell", "getprop", "ro.product.model"], s) {
        status.model = m;
    }
    if let Ok(b) = adb(&["shell", "dumpsys", "battery"], s) {
        for line in b.lines() {
            if let Some(v) = line.trim().strip_prefix("level: ") {
                status.battery_level = v.trim().parse().ok();
            }
            if let Some(v) = line.trim().strip_prefix("status: ") {
                status.charging = Some(matches!(v.trim(), "2" | "5"));
            }
        }
    }
    Ok(status)
}

/// Номер телефона: только символы, допустимые в URI tel:/smsto: и безопасные
/// для shell устройства (ам-инъекция через `&`/`;` исключена whitelist'ом).
fn valid_number(n: &str) -> bool {
    !n.is_empty()
        && n.chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '(' | ')' | ' ' | '#' | '*'))
}

/// Имя пакета: [A-Za-z0-9_.]
fn valid_package(p: &str) -> bool {
    !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
}

#[tauri::command(async)]
pub fn phone_call(number: &str, serial: Option<String>) -> Result<String, String> {
    if !valid_number(number) {
        return Err(trf!("недопустимый номер: {number}", "invalid number: {number}"));
    }
    // Открываем дозванивалку, но не набираем сразу — наберёт пользователь.
    adb(
        &[
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.DIAL",
            "-d",
            &format!("tel:{number}"),
        ],
        serial.as_deref(),
    )?;
    Ok(trf!("Открываю набор номера {number} на телефоне", "Opening {number} on the phone"))
}

#[tauri::command(async)]
pub fn phone_sms(number: &str, text: &str, serial: Option<String>) -> Result<String, String> {
    if !valid_number(number) {
        return Err(trf!("недопустимый номер: {number}", "invalid number: {number}"));
    }
    // Открываем черновик SMS — отправку подтверждает пользователь на телефоне.
    adb(
        &[
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.SENDTO",
            "-d",
            &format!("smsto:{number}"),
            "--es",
            "sms_body",
            &adb_shell_quote(text),
        ],
        serial.as_deref(),
    )?;
    Ok(trf!("Черновик SMS для {number} открыт на телефоне — подтвердите отправку там", "SMS draft for {number} is open on the phone — confirm sending there"))
}

#[tauri::command(async)]
pub fn phone_open_app(package: &str, serial: Option<String>) -> Result<String, String> {
    if !valid_package(package) {
        return Err(trf!("недопустимое имя пакета: {package}", "invalid package name: {package}"));
    }
    adb(
        &[
            "shell",
            "monkey",
            "-p",
            package,
            "-c",
            "android.intent.category.LAUNCHER",
            "1",
        ],
        serial.as_deref(),
    )?;
    Ok(trf!("Запускаю {package} на телефоне", "Launching {package} on the phone"))
}

#[tauri::command]
pub async fn phone_screenshot(app: tauri::AppHandle, serial: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || phone_screenshot_blocking(&app, serial.as_deref()))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn phone_screenshot_blocking(app: &tauri::AppHandle, s: Option<&str>) -> Result<String, String> {
    let mut full: Vec<String> = Vec::new();
    if let Some(s) = s.filter(|s| !s.trim().is_empty()) {
        full.push("-s".into());
        full.push(s.trim().into());
    }
    full.extend(["exec-out".into(), "screencap".into(), "-p".into()]);
    let raw = std::process::Command::new("adb")
        .args(&full)
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| trf!("adb недоступен: {e}", "adb is not available: {e}"))?;
    if raw.stdout.is_empty() {
        let e = String::from_utf8_lossy(&raw.stderr).trim().to_string();
        return Err(trf!(
            "телефон вернул пустой снимок: {}",
            "the phone returned an empty screenshot: {}",
            e
        ));
    }
    let dir = data_dir(app).join("screenshots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // миллисекунды: два снимка в одну секунду молча перезаписывали друг друга
    let path = dir.join(format!(
        "phone_{}.png",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::write(&path, &raw.stdout).map_err(|e| e.to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&raw.stdout);
    Ok(format!("data:image/png;base64,{b64}"))
}

#[tauri::command(async)]
pub fn phone_screen(on: bool, serial: Option<String>) -> Result<String, String> {
    if on {
        adb(&["shell", "input", "keyevent", "KEYCODE_WAKEUP"], serial.as_deref())?;
        Ok(tr!("Экран телефона разбужен", "Phone screen woken up"))
    } else {
        adb(
            &["shell", "input", "keyevent", "KEYCODE_SLEEP"],
            serial.as_deref(),
        )?;
        Ok(tr!("Экран телефона выключен", "Phone screen turned off"))
    }
}

#[tauri::command(async)]
pub fn phone_send_text(text: &str, serial: Option<String>) -> Result<String, String> {
    // adb склеивает аргументы и передаёт /bin/sh устройства: без экранирования
    // `hi; reboot` исполнится как команда, а пробелы разорвут `input text`.
    adb(
        &["shell", "input", "text", &adb_shell_quote(text)],
        serial.as_deref(),
    )?;
    Ok(tr!("Текст введён", "Text entered"))
}

/// «Найди телефон» (этап 28): разбудить экран, медиа-громкость на максимум,
/// запустить воспроизведение (последний трек) — каждый шаг best-effort,
/// результат честно описывается. Работает только по USB (adb).
#[tauri::command(async)]
pub async fn phone_find(serial: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let s = serial.as_deref();
        // телефон вообще на связи?
        let devices = adb(&["devices"], None)?;
        let connected = devices
            .lines()
            .skip(1)
            .filter_map(|l| l.split_whitespace().next())
            .any(|dev| s.is_none() || s == Some(dev));
        if !connected {
            return Err(tr!("Телефон не подключён по USB — adb его не видит. «Где телефон» работает только по проводу.", "The phone is not connected via USB — adb does not see it. “Where is my phone” only works over the cable.").into());
        }
        let mut done: Vec<String> = Vec::new();
        // разбудить экран
        if adb(&["shell", "input", "keyevent", "KEYCODE_WAKEUP"], s).is_ok() {
            done.push(tr!("разбудила экран", "woke the screen"));
        }
        // медиа-громкость на максимум
        if adb(&["shell", "media", "volume", "--stream", "3", "--set", "15"], s).is_ok() {
            done.push(tr!("звук на максимум", "volume to max"));
        }
        // запустить воспроизведение (последний трек/радио)
        let play = adb(&["shell", "cmd", "media_session", "dispatch", "play"], s);
        if play.is_ok() {
            done.push(tr!("запустила воспроизведение", "started playback"));
        }
        let mut msg = done.join(", ");
        if play.is_err() {
            msg.push_str(&tr!(". Звук мог не запуститься — нет активного плеера, но экран и громкость сработали.", ". Playback may not have started — no active player, but the screen and volume worked."));
        }
        Ok(msg)
    })
    .await
    .map_err(|e| trf!("задача: {e}", "task: {e}"))?
}

#[tauri::command(async)]
pub fn phone_tap(x: i32, y: i32, serial: Option<String>) -> Result<String, String> {
    adb(&["shell", "input", "tap", &x.to_string(), &y.to_string()], serial.as_deref())?;
    Ok(trf!("Тап {x},{y}", "Tap {x},{y}"))
}

#[tauri::command(async)]
pub fn phone_list_packages(filter: &str, serial: Option<String>) -> Result<Vec<String>, String> {
    let out = adb(
        &["shell", "pm", "list", "packages", "-3"],
        serial.as_deref(),
    )?;
    let f = filter.to_lowercase();
    let mut list: Vec<String> = out
        .lines()
        .filter_map(|l| l.strip_prefix("package:"))
        .filter(|p| f.is_empty() || p.to_lowercase().contains(&f))
        .take(40)
        .map(|s| s.to_string())
        .collect();
    list.sort();
    Ok(list)
}

#[tauri::command(async)]
pub fn phone_install(apk_path: &str, serial: Option<String>) -> Result<String, String> {
    adb(&["install", "-r", apk_path], serial.as_deref())?;
    Ok(trf!("APK {apk_path} установлен", "APK {apk_path} installed"))
}

#[tauri::command]
pub async fn phone_mirror(app: tauri::AppHandle, serial: Option<String>) -> Result<String, String> {
    // То же, что скриншот, но по запросу «покажи экран» — псевдоним для ясности.
    phone_screenshot(app, serial).await
}

// ── Телефон по Wi-Fi (adb over TCP, Android 11+ «Беспроводная отладка») ──────

/// Адрес `ip[:port]` — только цифры, точки, двоеточия; порт 1–65535.
/// Строка уходит аргументом в adb без shell, валидация отсекает инъекцию.
fn valid_addr(addr: &str) -> bool {
    let Some((ip, port)) = addr.rsplit_once(':') else { return false };
    if ip.is_empty() || ip.chars().any(|c| !c.is_ascii_digit() && c != '.') {
        return false;
    }
    matches!(port.parse::<u16>(), Ok(p) if p > 0)
}

/// Сопряжение по Wi-Fi: телефон → Для разработчиков → Беспроводная отладка →
/// «Сопряжение устройства с кодом» — на экране IP:ПОРТ и 6-значный код.
/// Разовое действие: после сопряжения используется только «Подключить».
#[tauri::command(async)]
pub fn phone_wifi_pair(addr: &str, code: &str) -> Result<String, String> {
    if !valid_addr(addr) {
        return Err(tr!(
            "неверный адрес — формат IP:ПОРТ, например 192.168.1.5:37123",
            "invalid address — use IP:PORT format, e.g. 192.168.1.5:37123"
        ));
    }
    if !code.chars().all(|c| c.is_ascii_digit()) || code.len() != 6 {
        return Err(tr!(
            "код сопряжения — 6 цифр с экрана телефона",
            "pairing code is 6 digits shown on the phone"
        ));
    }
    adb(&["pair", addr, code], None).map(|_| {
        tr!(
            "Сопрягла. Теперь «Подключить» с портом отладки (он на экране телефона ниже кода)",
            "Paired. Now press Connect with the debug port (shown on the phone below the code)"
        )
    })
}

/// Подключение по Wi-Fi к УЖЕ сопряжённому телефону: addr = IP:ПОРТ отладки
/// (порт на экране «Беспроводная отладка», меняется при каждом включении).
#[tauri::command(async)]
pub fn phone_wifi_connect(addr: &str) -> Result<String, String> {
    if !valid_addr(addr) {
        return Err(tr!(
            "неверный адрес — формат IP:ПОРТ",
            "invalid address — use IP:PORT format"
        ));
    }
    let out = adb(&["connect", addr], None)?;
    let lower = out.to_lowercase();
    if lower.contains("connected") || lower.contains("подключен") {
        Ok(tr!("Телефон подключён по Wi-Fi", "Phone connected over Wi-Fi"))
    } else {
        Err(out)
    }
}

/// Отключить Wi-Fi-устройство adb.
#[tauri::command(async)]
pub fn phone_wifi_disconnect(addr: &str) -> Result<String, String> {
    if !valid_addr(addr) {
        return Err(tr!("неверный адрес — формат IP:ПОРТ", "invalid address — use IP:PORT format"));
    }
    adb(&["disconnect", addr], None).map(|_| tr!("Отключила", "Disconnected"))
}

/// Список adb-устройств с состоянием (USB + Wi-Fi) — для статуса в ⚙.
#[tauri::command(async)]
pub fn phone_wifi_devices() -> Vec<String> {
    adb(&["devices"], None)
        .map(|out| {
            out.lines()
                .skip(1)
                .filter(|l| !l.trim().is_empty())
                .map(|l| l.trim().to_string())
                .collect()
        })
        .unwrap_or_default()
}
