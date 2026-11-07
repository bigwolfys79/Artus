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
//!
//! ВАЖНО О ФОРМАТЕ СТРОК: парсер плагина принимает и "ctrl", и "control",
//! но HotKey::into_string() канонизирует модификатор как "control+"
//! (control+alt+a). Слот хранит ТОЛЬКО канонический вид (into_string
//! зарегистрированного Shortcut), и dispatch сравнивает нажатие — тоже
//! into_string приходящего Shortcut — с этим каноном. Раньше слот держал
//! исходную "ctrl+..."-строку: сравнение никогда не совпадало, хоткеи были
//! мертвы (в т.ч. в прежнем hardcoded-коде lib.rs).

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::tr;
use crate::trf;

/// Порядок слотов фиксирует и порядок в UI ⚙ (фронт строит поля по этому же списку).
const IDS: [&str; 5] = ["window", "mute", "dictation", "settings", "chat"];
const DEFAULTS: [&str; 5] = ["ctrl+alt+a", "ctrl+alt+m", "ctrl+alt+d", "ctrl+alt+s", "ctrl+alt+q"];

struct Slot {
    /// каноническое сочетание (into_string зарегистрированного Shortcut;
    /// "" — выключен). Нажатия сравниваются с ним.
    combo: String,
    /// зарегистрированный Shortcut плагина (для unregister)
    registered: Option<Shortcut>,
    /// true, если сейчас стоит boot-фолбэк (мьют на shift+m): фронт при старте
    /// просит дефолт — не отбирайте фолбэк и не спамьте конфликтом в чат
    fallback: bool,
}

impl Slot {
    // const-конструктор: static-инициализация массива без Default-трейта
    const fn empty() -> Self {
        Slot { combo: String::new(), registered: None, fallback: false }
    }
}

static SLOTS: Mutex<[Slot; 5]> = Mutex::new([
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
    Slot::empty(),
]);

/// Зарегистрировать сочетание и запомнить слот канонической строкой.
fn register_slot(app: &tauri::AppHandle, slot: &mut Slot, combo: &str) -> Result<(), String> {
    let sc: Shortcut = combo
        .parse()
        .map_err(|e| trf!("не разобрать сочетание «{combo}» ({e})", "cannot parse the combination “{combo}” ({e})"))?;
    app.global_shortcut()
        .register(sc)
        .map_err(|e| {
            // сырой текст плагина ("HotKey already registered: HotKey { mods… }")
            // в чате выглядит как мусор: оставляем только суть
            let raw = e.to_string();
            if raw.contains("already registered") {
                tr!("сочетание уже занято другой программой", "the combination is already taken by another program")
            } else {
                trf!("{combo}: {e}", "{combo}: {e}")
            }
        })?;
    slot.combo = sc.into_string().to_lowercase(); // канон плагина: "control+alt+a"
    slot.registered = Some(sc);
    slot.fallback = false;
    Ok(())
}

/// Снять хоткей слота (если зарегистрирован) и очистить слот.
fn unregister_slot(app: &tauri::AppHandle, slot: &mut Slot) {
    if let Some(old) = slot.registered.take() {
        let _ = app.global_shortcut().unregister(old);
    }
    slot.combo.clear();
}

/// Регистрация дефолтов при старте приложения (из lib.rs setup).
/// Фолбэк мьюта: ctrl+alt+m занят → пробуем ctrl+alt+shift+m. Пользователь
/// может задать своё сочетание в ⚙ — hotkeys_register перекроет.
pub fn boot(app: &tauri::AppHandle) {
    for (i, default) in DEFAULTS.iter().enumerate() {
        let default = *default; // &str из &[&str; 5]
        let Ok(mut slots) = SLOTS.lock() else { continue };
        let slot = &mut slots[i];
        // мьют: если основной вариант занят, пробуем fallback — и только один
        // регистратор на слот (повторный register того же хоткея вернул бы Err
        // AlreadyRegistered, и слот оставался бы незаполненным)
        let candidates: &[&str] = if default == "ctrl+alt+m" {
            &["ctrl+alt+m", "ctrl+alt+shift+m"]
        } else {
            &[default]
        };
        let mut ok = false;
        for (n, c) in candidates.iter().enumerate() {
            match register_slot(app, slot, c) {
                Ok(()) => {
                    ok = true;
                    slot.fallback = n > 0; // сработал не дефолт, а запасной вариант
                    break;
                }
                Err(e) => eprintln!("hotkeys boot: {e}"),
            }
        }
        if !ok {
            // занят другой программой — хоткей не работает, пока пользователь
            // не выберет свободное сочетание в ⚙ (конфликт там покажется честно)
            eprintln!("hotkeys boot: ни один вариант {default:?} не зарегистрировался — смените в ⚙");
        }
    }
}

/// Перерегистрация по списку id→combo с фронта (после старта и при каждом
/// сохранении ⚙). Пустая строка = выключить хоткей. Возвращает пары
/// [id, ошибка]: пустая ошибка = успех; отсутствующий id = не трогаем.
/// При неудачной смене прежнее сочетание восстанавливается — рабочие хоткеи
/// не теряются из-за одной опечатки.
#[tauri::command]
pub fn hotkeys_register(app: tauri::AppHandle, combos: HashMap<String, String>) -> Result<Vec<[String; 2]>, String> {
    let mut results: Vec<[String; 2]> = Vec::new();
    let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;

    for (i, id) in IDS.iter().enumerate() {
        let Some(raw) = combos.get(*id) else { continue };
        let new_combo = raw.trim().to_lowercase();
        let app2 = app.clone();
        let slot = &mut slots[i];
        if slot.combo == canonical(&new_combo) {
            continue; // не менялся — не трогаем (не отбираем занятые хуки)
        }
        if slot.fallback && canonical(&new_combo) == canonical(DEFAULTS[i]) {
            continue; // фронт при старте попросил дефолт — фолбэк жив, конфликта нет
        }
        // прежний слот — на случай отката
        let prev_combo = slot.combo.clone();
        let prev_shortcut = slot.registered.take();
        unregister_slot(&app2, slot);
        if new_combo.is_empty() {
            results.push([(*id).into(), String::new()]);
            continue;
        }
        if let Err(e) = register_slot(&app2, slot, &new_combo) {
            // откат: возвращаем прежнее сочетание, чтобы хоткей не пропал
            if let Some(old) = prev_shortcut {
                if app2.global_shortcut().register(old).is_ok() {
                    slot.registered = Some(old);
                    slot.combo = prev_combo;
                }
            }
            results.push([(*id).into(), e]);
        }
    }
    Ok(results)
}

/// Приостановить ВСЕ хоткеи (капчер в ⚙: поле в фокусе — иначе собственный
/// хоткей "съедает" нажатие, и поле его не видит). Сочетания сохраняются.
#[tauri::command]
pub fn hotkeys_suspend(app: tauri::AppHandle) -> Result<(), String> {
    let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
    for slot in slots.iter_mut() {
        if let Some(sc) = slot.registered.take() {
            let _ = app.global_shortcut().unregister(sc);
        }
    }
    Ok(())
}

/// Вернуть все хоткеи по сохранённым сочетаниям (поле капчера потеряло фокус).
#[tauri::command]
pub fn hotkeys_resume(app: tauri::AppHandle) -> Result<(), String> {
    let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
    for slot in slots.iter_mut() {
        if slot.registered.is_none() && !slot.combo.is_empty() {
            if let Ok(sc) = slot.combo.parse::<Shortcut>() {
                if app.global_shortcut().register(sc).is_ok() {
                    slot.registered = Some(sc);
                }
                // если сочетание за время капчера заняли — хоткей молча не встал:
                // следующее hotkeys_register с фронта сообщит об этом честно
            }
        }
    }
    Ok(())
}

/// Канонический вид строки сочетания (into_string от разобранного Shortcut),
/// чтобы сравнение «не менялся» было честным при любой форме записи ("ctrl"/"control").
fn canonical(combo: &str) -> String {
    if combo.is_empty() {
        return String::new();
    }
    match combo.parse::<Shortcut>() {
        Ok(sc) => sc.into_string().to_lowercase(),
        Err(_) => combo.to_lowercase(),
    }
}

/// Обработка нажатия из общего обработчика lib.rs: key — into_string() от
/// нажатого Shortcut плагина ("control+alt+a"). Возвращает true, если наше.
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
