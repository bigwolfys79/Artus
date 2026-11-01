use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Каталог данных приложения: лог, заметки, скриншоты.
pub fn data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Выполнить PowerShell-скрипт, вернуть stdout (или ошибку с stderr).
pub fn ps(script: &str) -> Result<String, String> {
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| format!("не удалось запустить PowerShell: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Выполнить adb с аргументами.
pub fn adb(args: &[&str], serial: Option<&str>) -> Result<String, String> {
    let mut full: Vec<String> = Vec::new();
    if let Some(s) = serial {
        if !s.trim().is_empty() {
            full.push("-s".into());
            full.push(s.trim().into());
        }
    }
    full.extend(args.iter().map(|s| s.to_string()));
    let out = std::process::Command::new("adb")
        .args(&full)
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| format!("adb недоступен: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() && !stdout.is_empty() {
        Ok(stdout)
    } else if !stderr.is_empty() {
        Err(stderr)
    } else if stdout.is_empty() {
        Ok(String::new())
    } else {
        Ok(stdout)
    }
}

/// Открыть URL, путь или программу. `cmd /C start` интерпретирует
/// метасимволы (& | % ^) во всей строке — а target приходит из распознанной
/// речи и LLM, поэтому всё, что можно, уводим с cmd, остальное валидируем.
pub fn open_in_shell(target: &str) -> Result<(), String> {
    // URL — через протокольный обработчик Windows, без shell-интерпретации
    if target.starts_with("http://") || target.starts_with("https://") {
        return std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", target])
            .creation_flags(0x08000000)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("не удалось открыть: {e}"));
    }
    // shell:-URI и пути (папки, ярлыки .lnk) — explorer сам разберётся
    if target.starts_with("shell:") || target.contains('\\') || target.contains('/') {
        return std::process::Command::new("explorer")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("не удалось открыть: {e}"));
    }
    // голое имя программы (start дополнительно ищет в App Paths):
    // cmd опасен — допускаем только имена без метасимволов
    if target.contains(['"', '&', '|', '<', '>', '^', '%', '!', '\n', '\r']) {
        return Err(format!("недопустимые символы в названии «{target}»"));
    }
    std::process::Command::new("cmd")
        .args(["/C", "start", "", target])
        .creation_flags(0x08000000)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("не удалось открыть: {e}"))
}

pub trait CreationFlags {
    fn creation_flags(&mut self, flags: u32) -> &mut Self;
}

impl CreationFlags for std::process::Command {
    #[cfg(windows)]
    fn creation_flags(&mut self, flags: u32) -> &mut Self {
        std::os::windows::process::CommandExt::creation_flags(self, flags)
    }
    #[cfg(not(windows))]
    fn creation_flags(&mut self, _flags: u32) -> &mut Self {
        self
    }
}
