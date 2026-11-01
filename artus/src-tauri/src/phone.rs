use base64::Engine;
use serde::Serialize;

use crate::util::{adb, data_dir, CreationFlags};

#[derive(Serialize)]
pub struct PhoneStatus {
    pub connected: bool,
    pub serial: String,
    pub model: String,
    pub battery_level: Option<u32>,
    pub charging: Option<bool>,
}

#[tauri::command]
pub async fn phone_status(serial: Option<String>) -> Result<PhoneStatus, String> {
    let s = serial.as_deref();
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

#[tauri::command]
pub fn phone_call(number: &str, serial: Option<String>) -> Result<String, String> {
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
    Ok(format!("Открываю набор номера {number} на телефоне"))
}

#[tauri::command]
pub fn phone_sms(number: &str, text: &str, serial: Option<String>) -> Result<String, String> {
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
            text,
        ],
        serial.as_deref(),
    )?;
    Ok(format!("Черновик SMS для {number} открыт на телефоне — подтвердите отправку там"))
}

#[tauri::command]
pub fn phone_open_app(package: &str, serial: Option<String>) -> Result<String, String> {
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
    Ok(format!("Запускаю {package} на телефоне"))
}

#[tauri::command]
pub async fn phone_screenshot(app: tauri::AppHandle, serial: Option<String>) -> Result<String, String> {
    let mut full: Vec<String> = Vec::new();
    if let Some(s) = serial.as_deref().filter(|s| !s.trim().is_empty()) {
        full.push("-s".into());
        full.push(s.trim().into());
    }
    full.extend(["exec-out".into(), "screencap".into(), "-p".into()]);
    let raw = std::process::Command::new("adb")
        .args(&full)
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| format!("adb недоступен: {e}"))?;
    if raw.stdout.is_empty() {
        return Err(format!(
            "телефон вернул пустой снимок: {}",
            String::from_utf8_lossy(&raw.stderr).trim()
        ));
    }
    let dir = data_dir(&app).join("screenshots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!(
        "phone_{}.png",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    ));
    std::fs::write(&path, &raw.stdout).map_err(|e| e.to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&raw.stdout);
    Ok(format!("data:image/png;base64,{b64}"))
}

#[tauri::command]
pub fn phone_screen(on: bool, serial: Option<String>) -> Result<String, String> {
    if on {
        adb(&["shell", "input", "keyevent", "KEYCODE_WAKEUP"], serial.as_deref())?;
        Ok("Экран телефона разбужен".into())
    } else {
        adb(
            &["shell", "input", "keyevent", "KEYCODE_SLEEP"],
            serial.as_deref(),
        )?;
        Ok("Экран телефона выключен".into())
    }
}

#[tauri::command]
pub fn phone_send_text(text: &str, serial: Option<String>) -> Result<String, String> {
    // Ввод текста в текущее поле на телефоне (кавычки adb сам обработает).
    adb(&["shell", "input", "text", text], serial.as_deref())?;
    Ok("Текст введён".into())
}

#[tauri::command]
pub fn phone_tap(x: i32, y: i32, serial: Option<String>) -> Result<String, String> {
    adb(&["shell", "input", "tap", &x.to_string(), &y.to_string()], serial.as_deref())?;
    Ok(format!("Тап {x},{y}"))
}

#[tauri::command]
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

#[tauri::command]
pub fn phone_install(apk_path: &str, serial: Option<String>) -> Result<String, String> {
    adb(&["install", "-r", apk_path], serial.as_deref())?;
    Ok(format!("APK {apk_path} установлен"))
}

#[tauri::command]
pub async fn phone_mirror(app: tauri::AppHandle, serial: Option<String>) -> Result<String, String> {
    // То же, что скриншот, но по запросу «покажи экран» — псевдоним для ясности.
    phone_screenshot(app, serial).await
}
