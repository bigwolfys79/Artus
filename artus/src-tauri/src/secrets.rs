//! Секреты (API-ключи, токены) — вне WebView. Раньше sttKey/haToken лежали
//! plaintext в localStorage: любой скрипт окна, дамп WebView или расширение
//! отладки получал их даром. Теперь ключи шифруются DPAPI под учётную запись
//! пользователя (CryptProtectData) и хранятся в appdata/secrets.bin.
//! Расшифровать их может только процесс того же пользователя Windows.

use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::util::data_dir;

/// Дополнительная энтропия DPAPI — привязывает блобы к приложению
/// (чужой процесс того же пользователя не сможет расшифровать без неё).
const ENTROPY: &[u8] = b"artus.com.bigwo.secrets.v1";

#[repr(C)]
struct DataBlob {
    cb: u32,
    pb: *mut u8,
}

#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(
        data_in: *const DataBlob,
        sz_desc: *const u16,
        entropy: *const DataBlob,
        reserved: *const std::ffi::c_void,
        prompt: *const std::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
    fn CryptUnprotectData(
        data_in: *const DataBlob,
        ppsz_desc: *mut *mut u16,
        entropy: *const DataBlob,
        reserved: *const std::ffi::c_void,
        prompt: *const std::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
    fn LocalFree(mem: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
}

const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

fn blob_from(bytes: &[u8]) -> DataBlob {
    DataBlob {
        cb: bytes.len() as u32,
        pb: bytes.as_ptr() as *mut u8,
    }
}

fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        let in_blob = blob_from(plain);
        let entropy = blob_from(ENTROPY);
        let mut out = DataBlob { cb: 0, pb: std::ptr::null_mut() };
        let ok = CryptProtectData(
            &in_blob,
            std::ptr::null(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        );
        if ok == 0 {
            return Err("DPAPI: не удалось зашифровать".into());
        }
        let slice = std::slice::from_raw_parts(out.pb, out.cb as usize);
        let v = slice.to_vec();
        let _ = LocalFree(out.pb as *mut _);
        Ok(v)
    }
}

fn dpapi_unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        let in_blob = blob_from(blob);
        let entropy = blob_from(ENTROPY);
        let mut out = DataBlob { cb: 0, pb: std::ptr::null_mut() };
        let ok = CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        );
        if ok == 0 {
            return Err("DPAPI: не удалось расшифровать (другой пользователь?)".into());
        }
        let slice = std::slice::from_raw_parts(out.pb, out.cb as usize);
        let v = slice.to_vec();
        let _ = LocalFree(out.pb as *mut _);
        Ok(v)
    }
}

fn secrets_path(app: &tauri::AppHandle) -> std::path::PathBuf {
    data_dir(app).join("secrets.bin")
}

fn load_map(app: &tauri::AppHandle) -> HashMap<String, String> {
    std::fs::read_to_string(secrets_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_map(app: &tauri::AppHandle, map: &HashMap<String, String>) -> Result<(), String> {
    let path = secrets_path(app);
    let json = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("bin.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Все имена секретов с их расшифрованными значениями (для кэша фронтенда).
#[tauri::command]
pub fn secret_get_all(app: tauri::AppHandle) -> Result<Value, String> {
    let map = load_map(&app);
    let mut out = serde_json::Map::new();
    for (name, b64) in map {
        let blob = base64::engine::general_purpose::STANDARD
            .decode(&b64)
            .map_err(|e| format!("секрет {name}: {e}"))?;
        match dpapi_unprotect(&blob) {
            Ok(plain) => {
                out.insert(name, Value::String(String::from_utf8_lossy(&plain).into_owned()));
            }
            Err(e) => {
                // чужой профиль/повреждённый блоб: секрет недоступен, но не падаем
                eprintln!("secrets: {name}: {e}");
            }
        }
    }
    Ok(Value::Object(out))
}

/// Сохранить секрет (шифруется DPAPI под текущего пользователя).
#[tauri::command]
pub fn secret_set(app: tauri::AppHandle, name: String, value: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.len() > 64 {
        return Err("неверное имя секрета".into());
    }
    let mut map = load_map(&app);
    if value.is_empty() {
        map.remove(&name);
    } else {
        let blob = dpapi_protect(value.as_bytes())?;
        map.insert(name, base64::engine::general_purpose::STANDARD.encode(&blob));
    }
    save_map(&app, &map)
}

/// Удалить секрет.
#[tauri::command]
pub fn secret_delete(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let mut map = load_map(&app);
    map.remove(name.trim());
    save_map(&app, &map)
}

/// Есть ли сохранённый секрет (не раскрывая значение) — для индикации в UI.
#[tauri::command]
pub fn secret_exists(app: tauri::AppHandle, name: String) -> bool {
    load_map(&app).contains_key(name.trim())
}

/// JSON-статус (для отладки): список имён без значений.
#[tauri::command]
pub fn secret_names(app: tauri::AppHandle) -> Value {
    let mut names: Vec<String> = load_map(&app).keys().cloned().collect();
    names.sort();
    json!({ "names": names })
}
