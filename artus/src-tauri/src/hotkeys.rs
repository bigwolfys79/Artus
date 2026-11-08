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
    if combo.contains("mouse") {
        // кнопка мыши: OS-регистрации нет, ловит WH_MOUSE_LL-хук
        slot.combo = combo.trim().to_lowercase();
        slot.registered = None;
        slot.fallback = false;
        return Ok(());
    }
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

/// Регистрация дефолтов при старте приложения (из lib.rs setup).
/// Фолбэк мьюта: ctrl+alt+m занят → пробуем ctrl+alt+shift+m. Пользователь
/// может задать своё сочетание в ⚙ — hotkeys_register перекроет.
pub fn boot(app: &tauri::AppHandle) {
    let _ = HOOK_APP.set(app.clone());
    // ARTUS_NO_MOUSEHOOK=1 — диагностика: исключаем мышиный хук
    if std::env::var("ARTUS_NO_MOUSEHOOK").as_deref() != Ok("1") {
        start_mouse_hook();
    }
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
                    crate::meta::debug_trace(app.clone(), format!("hotkeys boot: {} -> {}", IDS[i], c));
                    break;
                }
                Err(e) => {
                    crate::meta::debug_trace(app.clone(), format!("hotkeys boot: {} FAIL: {}", IDS[i], e));
                    eprintln!("hotkeys boot: {e}");
                }
            }
        }
        if !ok {
            // занят другой программой — хоткей не работает, пока пользователь
            // не выберет свободное сочетание в ⚙ (конфликт там покажется честно)
            eprintln!("hotkeys boot: ни один вариант {default:?} не зарегистрировался — смените в ⚙");
        }
    }
    if let Ok(slots) = SLOTS.lock() {
        update_mouse_active_locked(&slots);
    }
}

/// Перерегистрация по списку id→combo с фронта (после старта и при каждом
/// сохранении ⚙). Пустая строка = выключить хоткей. Возвращает пары
/// [id, ошибка]: пустая ошибка = успех; отсутствующий id = не трогаем.
/// При неудачной смене прежнее сочетание восстанавливается — рабочие хоткеи
/// не теряются из-за одной опечатки.
#[tauri::command]
pub fn hotkeys_register(app: tauri::AppHandle, combos: HashMap<String, String>) -> Result<Vec<[String; 2]>, String> {
    // ТРИ ФАЗЫ. Plugin-вызовы register/unregister уходят в главный поток
    // (run_main_thread + ожидание), поэтому НЕЛЬЗЯ держать SLOTS.lock() во время
    // этих вызовов: нажатие клавиши в тот же миг → with_handler → dispatch →
    // SLOTS.lock() → взаимоблокировка. План собираем под замком, применяем без
    // него, результат фиксируем снова под замком.
    struct Change {
        index: usize,
        id: &'static str,
        old_shortcut: Option<Shortcut>,
        old_combo: String,
        new_combo: String, // "" — выключить
    }

    // ── Фаза 1: план изменений ──
    let mut plan: Vec<Change> = Vec::new();
    {
        let slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
        for (i, id) in IDS.iter().enumerate() {
            let Some(raw) = combos.get(*id) else { continue };
            let new_combo = raw.trim().to_lowercase();
            let slot = &slots[i];
            if slot.combo == canonical(&new_combo) {
                continue; // не менялся — не трогаем (не отбираем занятые хуки)
            }
            if slot.fallback && canonical(&new_combo) == canonical(DEFAULTS[i]) {
                continue; // фронт при старте попросил дефолт — фолбэк жив, конфликта нет
            }
            plan.push(Change {
                index: i,
                id,
                old_shortcut: slot.registered,
                old_combo: slot.combo.clone(),
                new_combo,
            });
        }
    } // замок отпущен ДО plugin-вызовов

    // ── Фаза 2: OS-регистрация/снятие (без замка) + откат при ошибке ──
    struct Applied {
        index: usize,
        combo: String,
        registered: Option<Shortcut>,
        fallback: bool,
    }
    let mut results: Vec<[String; 2]> = Vec::new();
    let mut applied: Vec<Applied> = Vec::new();
    for ch in &plan {
        if let Some(old) = ch.old_shortcut {
            let _ = app.global_shortcut().unregister(old);
        }
        if ch.new_combo.is_empty() {
            results.push([ch.id.into(), String::new()]);
            applied.push(Applied { index: ch.index, combo: String::new(), registered: None, fallback: false });
            continue;
        }
        let sc: Shortcut = match ch.new_combo.parse() {
            Ok(sc) => sc,
            Err(e) => {
                rollback_shortcut(&app, ch.old_shortcut);
                results.push([ch.id.into(), trf!("не разобрать сочетание «{}» ({e})", "cannot parse the combination “{}” ({e})", ch.new_combo)]);
                applied.push(Applied { index: ch.index, combo: String::new(), registered: None, fallback: false });
                continue;
            }
        };
        match app.global_shortcut().register(sc) {
            Ok(()) => applied.push(Applied {
                index: ch.index,
                combo: sc.into_string().to_lowercase(), // канон плагина: "control+alt+a"
                registered: Some(sc),
                fallback: false,
            }),
            Err(e) => {
                // откат: возвращаем прежнее сочетание, чтобы хоткей не пропал
                rollback_shortcut(&app, ch.old_shortcut);
                let raw = e.to_string();
                let msg = if raw.contains("already registered") {
                    tr!("сочетание уже занято другой программой", "the combination is already taken by another program")
                } else {
                    trf!("{}: {e}", "{}: {e}", ch.new_combo)
                };
                let (c, r) = match ch.old_shortcut {
                    Some(old) => (ch.old_combo.clone(), Some(old)),
                    None => (String::new(), None),
                };
                applied.push(Applied { index: ch.index, combo: c, registered: r, fallback: false });
                results.push([ch.id.into(), msg]);
            }
        }
    }

    // ── Фаза 3: коммит состояний слотов ──
    {
        let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
        for a in applied {
            let slot = &mut slots[a.index];
            slot.combo = a.combo;
            slot.registered = a.registered;
            slot.fallback = a.fallback;
        }
        update_mouse_active_locked(&slots);
    }
    if let Some(a) = HOOK_APP.get() {
        crate::meta::debug_trace(a.clone(), "hotkeys_register: applied".into());
    }
    Ok(results)
}

/// Вернуть прежний хоткей после неудачной регистрации нового (без замка).
fn rollback_shortcut(app: &tauri::AppHandle, old: Option<Shortcut>) {
    if let Some(old) = old {
        let _ = app.global_shortcut().register(old);
    }
}

/// Приостановить ВСЕ хоткеи (капчер в ⚙: поле в фокусе — иначе собственный
/// хоткей "съедает" нажатие, и поле его не видит). Сочетания сохраняются.
#[tauri::command]
pub fn hotkeys_suspend(app: tauri::AppHandle) -> Result<(), String> {
    HOOK_SUSPENDED.store(true, std::sync::atomic::Ordering::Relaxed);
    let mut slots = SLOTS.lock().map_err(|_| tr!("хоткеи заняты", "hotkeys are locked"))?;
    for slot in slots.iter_mut() {
        if let Some(sc) = slot.registered.take() {
            let _ = app.global_shortcut().unregister(sc);
        }
    }
    update_mouse_active_locked(&slots);
    Ok(())
}

/// Вернуть все хоткеи по сохранённым сочетаниям (поле капчера потеряло фокус).
#[tauri::command]
pub fn hotkeys_resume(app: tauri::AppHandle) -> Result<(), String> {
    HOOK_SUSPENDED.store(false, std::sync::atomic::Ordering::Relaxed);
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
    update_mouse_active_locked(&slots);
    Ok(())
}

// ── Клавиши мыши (глобальные) ────────────────────────────────────────────────
// RegisterHotKey умеет только клавиатуру, поэтому средняя (mouse3) и боковые
// (mouse4 «назад», mouse5 «вперёд») кнопки — через low-level хук WH_MOUSE_LL.
// Поддерживаются модификаторы: "ctrl+mouse4" и т.п. Наше нажатие проглатывается
// (return 1), чтобы кнопка не делала своего обычного дела (назад/вперёд).

mod mouse_raw {
    #[repr(C)]
    pub struct POINT {
        pub x: i32,
        pub y: i32,
    }
    #[repr(C)]
    pub struct MSLLHOOKSTRUCT {
        pub pt: POINT,
        pub mouse_data: u32,
        pub flags: u32,
        pub time: u32,
        pub extra_info: usize,
    }
    pub type HHOOK = *mut core::ffi::c_void;
    pub type LRESULT = isize;
    pub type WPARAM = usize;
    pub type LPARAM = isize;

    unsafe extern "system" {
        pub fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: unsafe extern "system" fn(i32, WPARAM, LPARAM) -> LRESULT,
            hmod: *mut core::ffi::c_void,
            thread_id: u32,
        ) -> HHOOK;
        pub fn CallNextHookEx(hhk: HHOOK, code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        pub fn GetMessageW(msg: *mut core::ffi::c_void, hwnd: *mut core::ffi::c_void, min: u32, max: u32) -> i32;
        pub fn GetAsyncKeyState(vkey: i32) -> i16;
    }
}

#[repr(C, align(8))]
struct MsgBuf([u8; 64]); // MSG x64 (~48 байт) с выравниванием под HANDLE/POINT

static MOUSE_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static HOOK_SUSPENDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static HOOK_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
/// Кнопка, чей DOWN мы проглотили как свой хоткей: парный UP тоже глотаем,
/// иначе чужое приложение получит «отпускание без нажатия».
static SWALLOWED_BTN: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

const WM_MBUTTONDOWN: u32 = 0x0207;
const WM_MBUTTONUP: u32 = 0x0208;
const WM_XBUTTONDOWN: u32 = 0x020B;
const WM_XBUTTONUP: u32 = 0x020C;
const WH_MOUSE_LL: i32 = 14;

/// Поддерживать флаг «есть живые мышиные хоткеи»: колбэк хука срабатывает на
/// КАЖДОЕ движение мыши в системе и обязан отрабатывать мгновенно, поэтому
/// тяжёлый путь (лок, dispatch) — только когда флаг поднят.
/// Вызывать ТОЛЬКО держа SLOTS.lock(): внутри повторный захват невозможен
/// (std Mutex не реентерабельный) — иначе самодедлок в hotkeys_register,
/// который держит замок на весь цикл перерегистрации.
fn update_mouse_active_locked(slots: &[Slot; 5]) {
    let on = !HOOK_SUSPENDED.load(std::sync::atomic::Ordering::Relaxed)
        && slots
            .iter()
            .any(|sl| !sl.combo.is_empty() && sl.combo.contains("mouse"));
    MOUSE_ACTIVE.store(on, std::sync::atomic::Ordering::Relaxed);
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: mouse_raw::WPARAM, lparam: mouse_raw::LPARAM) -> mouse_raw::LRESULT {
    if code >= 0 && MOUSE_ACTIVE.load(std::sync::atomic::Ordering::Relaxed) {
        let data = unsafe { &*(lparam as *const mouse_raw::MSLLHOOKSTRUCT) };
        let msg = wparam as u32;
        // парный UP проглоченного DOWN: сиротское «отпускание без нажатия»
        // чужим приложениям не отправляем
        if matches!(msg, WM_MBUTTONUP | WM_XBUTTONUP) {
            let up_btn = match msg {
                WM_MBUTTONUP => Some(3u8),
                WM_XBUTTONUP => match (data.mouse_data >> 16) & 0xFFFF {
                    1 => Some(4u8),
                    2 => Some(5u8),
                    _ => None,
                },
                _ => None,
            };
            if let Some(b) = up_btn {
                if SWALLOWED_BTN.swap(0, std::sync::atomic::Ordering::Relaxed) == b {
                    return 1;
                }
            }
        }
        let btn: Option<u8> = match msg {
            WM_MBUTTONDOWN => Some(3),
            WM_XBUTTONDOWN => match (data.mouse_data >> 16) & 0xFFFF {
                1 => Some(4), // XBUTTON1 — боковая «назад»
                2 => Some(5), // XBUTTON2 — боковая «вперёд»
                _ => None,
            },
            _ => None,
        };
        if let Some(n) = btn {
            let mut parts: Vec<&str> = Vec::new();
            if unsafe { mouse_raw::GetAsyncKeyState(0x11) } as u16 & 0x8000 != 0 { parts.push("ctrl"); }
            if unsafe { mouse_raw::GetAsyncKeyState(0x12) } as u16 & 0x8000 != 0 { parts.push("alt"); }
            if unsafe { mouse_raw::GetAsyncKeyState(0x10) } as u16 & 0x8000 != 0 { parts.push("shift"); }
            let combo = if parts.is_empty() {
                format!("mouse{n}")
            } else {
                format!("{}+mouse{n}", parts.join("+"))
            };
            // СНАЧАЛА проверяем совпадение под коротким замком (наносекунды),
            // и только наше нажатие глотаем и уводим действие из колбэка:
            // чужие кнопки (назад/вперёд в браузере) работают как раньше
            let hit = SLOTS.lock().ok().and_then(|slots| {
                slots
                    .iter()
                    .zip(IDS.iter())
                    .find(|(sl, _)| !sl.combo.is_empty() && sl.combo == combo)
                    .map(|(sl, _)| sl.combo.clone())
            });
            if let (Some(combo2), Some(app)) = (hit, HOOK_APP.get()) {
                // действие ВНЕ колбэка: синхронный вызов окна отсюда (is_visible/
                // hide) блокирует главный поток, ждущий доставки этого же ввода
                SWALLOWED_BTN.store(n, std::sync::atomic::Ordering::Relaxed);
                let app2 = app.clone();
                tauri::async_runtime::spawn(async move {
                    dispatch(&app2, &combo2);
                });
                return 1;
            }
        }
    }
    unsafe { mouse_raw::CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
}

/// Поток хука: ставится один раз на всё время жизни приложения. Пока нет
/// мышиных хоткеев (MOUSE_ACTIVE=false), колбэк мгновенно отдаёт событие дальше.
fn start_mouse_hook() {
    std::thread::spawn(|| unsafe {
        let hook = mouse_raw::SetWindowsHookExW(WH_MOUSE_LL, mouse_proc, std::ptr::null_mut(), 0);
        if hook.is_null() {
            eprintln!("mouse hook: не установился (WH_MOUSE_LL)");
            if let Some(a) = HOOK_APP.get() {
                crate::meta::debug_trace(a.clone(), "mouse hook: FAILED".into());
            }
            return;
        }
        if let Some(a) = HOOK_APP.get() {
            crate::meta::debug_trace(a.clone(), "mouse hook: installed, message loop starting".into());
        }
        let mut msg = MsgBuf([0u8; 64]);
        while mouse_raw::GetMessageW(msg.0.as_mut_ptr().cast(), std::ptr::null_mut(), 0, 0) > 0 {}
    });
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
