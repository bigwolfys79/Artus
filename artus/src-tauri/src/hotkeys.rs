//! ЕДИНЫЙ реестр глобальных хоткеев АРТУСА — все сочетания проекта живут
//! здесь: регистрация (boot), перерегистрация из ⚙ (hotkeys_register),
//! диспетч нажатий (dispatch из обработчика lib.rs). lib.rs больше не содержит
//! никаких собственных сочетаний.
//!
//! Список хоткеев (id, назначение, дефолт):
//!   window    — показать/скрыть главное окно       ctrl+alt+a
//!   mute      — приватный мьют прослушивания        ctrl+alt+m
//!   dictation — вкл/выкл диктовку                   ctrl+alt+d
//!   settings  — открыть окно настроек ⚙             ctrl+alt+s
//!   chat      — показать/скрыть чат                 ctrl+alt+q
//!
//! Сочетания пользователь меняет в ⚙ (фронт), они живут в settings
//! (localStorage недоступен Rust'у): после старта и при каждом сохранении
//! настроек фронт вызывает hotkeys_register. Пустая строка = хоткей выключен.
//! Для мьюта на boot есть фолбэк ctrl+alt+shift+m — пока пользователь не
//! задал своё сочетание (исторически ctrl+alt+m часто занят).

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::tr;
use crate::trf;

/// Порядок слотов фиксирует и порядок в UI ⚙ (фронт строит поля по этому же списку).
const IDS: [&str; 5] = ["window", "mute", "dictation", "settings", "chat"];
const DEFAULTS: [&str; 5] = ["ctrl+alt+a", "ctrl+alt+m", "ctrl+alt+d", "ctrl+alt+s", "ctrl+alt+q"];

#[derive(Default)]
struct Slot {
    /// нормализованная строка текущего сочетания ("" — выключен)
    combo: String,
    /// зарегистрированный Shortcut плагина (если зарегистрирован)
    registered: Option<Shortcut>,
}

impl Slot {
    // const-конструктор: static-инициализация массива без Default-трейта
    const fn empty() -> Self {
        Slot { combo: String::new(), registered: None }
    }
}

static SLOTS: Mutex<[Slot; 5]> = Mutex::new([
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
]);

/// Регистрация дефолтов при старте приложения (из lib.rs setup).
/// Фолбэк мьюта: ctrl+alt+m занят → пробуем ctrl+alt+shift+m. Пользователь
/// может задать своё сочетание в ⚙ — hotkeys_register перекроет.
pub fn boot(app: &tauri::AppHandle) {
    for (i, default) in DEFAULTS.iter().enumerate() {
        let default = *default; // &str из &[&str; 5]
        let mut combo = default.to_string();
        if default == "ctrl+alt+m" && app.global_shortcut().register(default).is_err() {
            combo = "ctrl+alt+shift+m".into();
            if app.global_shortcut().register(combo.as_str()).is_err() {
                eprintln!("не удалось зарегистрировать хоткей мьюта ни в одном варианте");
                continue;
            }
        } else if app.global_shortcut().register(default).is_err() {
            // занят другой программой — хоткей просто не работает, пока
            // пользователь не выберет свободное сочетание в ⚙ (см. help)
            eprintln!("хоткей {default} занят другой программой — смените в настройках (⚙)");
            continue;
        }
        if let Ok(mut slots) = SLOTS.lock() {
            slots[i].combo = combo.clone();
            slots[i].registered = default.parse::<Shortcut>().ok().or_else(|| combo.parse().ok());
        }
    }
}

/// Перерегистрация по списку id→combo с фронта (после старта и при каждом
/// сохранении ⚙). Пустая строка = выключить хоткей. Возвращает пары
/// [id, ошибка]: пустая ошибка = успех; отсутствующий id = не трогаем.
#[tauri::command]
pub fn hotkeys_register(app: tauri::AppHandle, combos: HashMap<String, String>) -> Result<Vec<[String; 2]>, String> {
    let mut results: Vec<[String; 2]> = Vec::new();
    let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
    let shortcuts = app.global_shortcut();

    for (i, id) in IDS.iter().enumerate() {
        let Some(raw) = combos.get(*id) else { continue };
        let new_combo = raw.trim().to_lowercase();
        let slot = &mut slots[i];
        if slot.combo == new_combo {
            continue; // не менялся — не трогаем (не отбираем занятые хуки)
        }
        if let Some(old) = slot.registered.take() {
            let _ = shortcuts.unregister(old);
            slot.combo.clear();
        }
        if new_combo.is_empty() {
            results.push([(*id).into(), String::new()]);
            continue;
        }
        match parse_combo(&new_combo) {
            Some(sc) => match shortcuts.register(sc) {
                Ok(()) => {
                    slot.combo = new_combo;
                    slot.registered = Some(sc);
                }
                Err(e) => results.push([(*id).into(), trf!("сочетание {new_combo} занято другой программой ({e})", "the combination {new_combo} is taken by another program ({e})")]),
            },
            None => results.push([(*id).into(), trf!("не разобрать сочетание «{new_combo}» (пример: ctrl+alt+s)", "cannot parse the combination “{new_combo}” (example: ctrl+alt+s)")]),
        }
    }
    Ok(results)
}

/// Обработка нажатия из общего обработчика lib.rs: key — нормализованная
/// строка плагина ("ctrl+alt+s"). Возвращает true, если нажатие наше.
pub fn dispatch(app: &tauri::AppHandle, key: &str) -> bool {
    let hit = {
        let Ok(slots) = SLOTS.lock() else { return false };
        let key = key.to_lowercase();
        IDS.iter()
            .zip(slots.iter())
            .find(|(_, s)| !s.combo.is_empty() && s.combo == key)
            .map(|(id, _)| *id)
    };
    match hit {
        Some("window") => {
            if let Some(win) = app.get_webview_window("main") {
                if win.is_visible().unwrap_or(false) {
                    let _ = win.hide();
                } else {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
            true
        }
        Some("mute") => {
            crate::stt::toggle_muted(app);
            true
        }
        Some("dictation") => {
            crate::dictation::hotkey_toggle(app);
            true
        }
        Some("settings") => {
            let app2 = app.clone();
            // открытие окна — в фоне: хук обработчика не блокируем
            tauri::async_runtime::spawn(async move {
                if let Err(e) = crate::meta::open_settings(app2).await {
                    eprintln!("hotkey settings: {e}");
                }
            });
            true
        }
        Some("chat") => {
            // чат — территория главного окна: сообщаем, оно знает состояние
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("hotkeys-chat", ());
            }
            true
        }
        _ => false,
    }
}

/// Строка combo ("ctrl+alt+s") → Shortcut плагина. Пустая/битая строка → None.
fn parse_combo(combo: &str) -> Option<Shortcut> {
    let s = combo.trim().to_lowercase();
    if s.is_empty() {
        return None;
    }
    // строку собирает UI-капчер фронта — доверяем её форме
    s.parse::<Shortcut>().ok()
}
