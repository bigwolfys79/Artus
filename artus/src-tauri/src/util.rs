use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

// ── Язык интерфейса (для пользовательских строк Rust-команд) ──────────────────
// Фронтенд синхронизирует uiLang командой set_ui_lang; пользовательские
// Ok/Err-строки команд формируются через макросы tr!/trf!.

static LANG_EN: AtomicBool = AtomicBool::new(false);

pub fn set_lang_en(en: bool) {
    LANG_EN.store(en, Ordering::Relaxed);
}

pub fn lang_en() -> bool {
    LANG_EN.load(Ordering::Relaxed)
}

/// Перевод строки без аргументов: `tr!("Сохранено", "Saved")`.
#[macro_export]
macro_rules! tr {
    ($ru:literal, $en:literal) => {
        if $crate::util::lang_en() {
            $en.to_string()
        } else {
            $ru.to_string()
        }
    };
}

/// Перевод с форматированием: `trf!("Открываю {p}", "Opening {p}", p = path)`.
/// Аргументы одни и те же для обоих языков; inline-захваты ({var}) тоже работают.
#[macro_export]
macro_rules! trf {
    ($ru:literal, $en:literal $(, $arg:expr)* $(,)?) => {
        if $crate::util::lang_en() {
            format!($en $(, $arg)*)
        } else {
            format!($ru $(, $arg)*)
        }
    };
}

/// Каталог данных приложения: лог, заметки, скриншоты.
/// Молчаливый fallback на «.» недопустим — записи ушли бы в произвольный
/// рабочий каталог; поэтому каскад LOCALAPPDATA → temp.
pub fn data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .or_else(|_| std::env::var("LOCALAPPDATA").map(|v| PathBuf::from(v).join("com.bigwo.artus")))
        .unwrap_or_else(|_| std::env::temp_dir().join("com.bigwo.artus"));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Выполнить PowerShell-скрипт, вернуть stdout (или ошибку с stderr).
pub fn ps(script: &str) -> Result<String, String> {
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| trf!("не удалось запустить PowerShell: {e}", "failed to start PowerShell: {e}"))?;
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
        .map_err(|e| trf!("adb недоступен: {e}", "adb is not available: {e}"))?;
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

/// Экранировать строку для shell на УСТРОЙСТВЕ: adb склеивает аргументы
/// после `shell` и передаёт их /bin/sh телефона — без кавычек текст вроде
/// `hi; reboot` исполнится как команда. Оборачиваем в одинарные кавычки.
pub fn adb_shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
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
            .map_err(|e| trf!("не удалось открыть: {e}", "failed to open: {e}"));
    }
    // shell:-URI и пути (папки, ярлыки .lnk) — explorer сам разберётся
    if target.starts_with("shell:") || target.contains('\\') || target.contains('/') {
        return std::process::Command::new("explorer")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| trf!("не удалось открыть: {e}", "failed to open: {e}"));
    }
    // голое имя программы (start дополнительно ищет в App Paths):
    // cmd опасен — допускаем только имена без метасимволов
    if target.contains(['"', '&', '|', '<', '>', '^', '%', '!', '\n', '\r']) {
        return Err(trf!("недопустимые символы в названии «{target}»", "invalid characters in the name “{target}”"));
    }
    std::process::Command::new("cmd")
        .args(["/C", "start", "", target])
        .creation_flags(0x08000000)
        .spawn()
        .map(|_| ())
        .map_err(|e| trf!("не удалось открыть: {e}", "failed to open: {e}"))
}

/// Фронтенд сообщает текущий язык интерфейса (uiLang): init и каждое
/// переключение. Пользовательские строки Ok/Err команд переводятся через tr!/trf!.
#[tauri::command]
pub fn set_ui_lang(lang: String) {
    set_lang_en(lang.trim().eq_ignore_ascii_case("en"));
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
