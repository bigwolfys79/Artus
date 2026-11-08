//! Этапы 7 и 12: ввод в чужие окна и управление системой.
//! • type_text — напечатать текст в активное окно (диктовка);
//! • window_action — свернуть/развернуть/закрыть/переключить (клавиатурные
//!   комбинации через enigo — работают в любом приложении);
//! • mouse_click / mouse_scroll — клик и прокрутка по координатам.

use enigo::{Enigo, Keyboard, Mouse, Settings};
use std::sync::Mutex;

use crate::util::ps;
use crate::{tr, trf};

fn enigo() -> Result<Enigo, String> {
    Enigo::new(&Settings::default()).map_err(|e| trf!("не удалось инициализировать ввод: {e}", "failed to initialize input: {e}"))
}

/// Экранировать метасимволы regex (заголовок окна подставляется в -match):
/// заголовок с `[`/`(`/`?` без экранирования даёт ошибку regex или
/// ложные срабатывания.
fn regex_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if "\\.^$|?*+()[]{}".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Вывести окно на передний план (по заголовку «YouTube» или процессу «firefox»)
/// и вернуть его заголовок и прямоугольник (left, top, right, bottom).
///
/// Windows отклоняет SetForegroundWindow из фонового процесса (foreground
/// lock). ВАЖНО: обход через симуляцию Alt НЕ годится — одиночный Alt
/// открывает меню приложения (в Firefox следующая «f» открывает меню «Файл»),
/// и все последующие клавиши съедаются меню. Рабочий обход — AttachThreadInput
/// к потоку активного окна + SetForegroundWindow + SwitchToThisWindow + проверка.
fn window_rect(
    process: Option<String>,
    title: Option<String>,
    prefer_title: bool,
) -> Result<(String, i32, i32, i32, i32), String> {
    // значения подставляются в PS-строку в одинарных кавычках — экранируем ';
    // заголовок идёт в regex (-match) — экранируем и метасимволы
    let esc = |s: &str| s.replace('\'', "''");
    let process = process.as_deref().map(esc).unwrap_or_default();
    let title = title.as_deref().map(|t| regex_escape(&esc(t))).unwrap_or_default();
    if process.is_empty() && title.is_empty() {
        return Err(tr!("укажите процесс или заголовок окна", "specify a process or window title").into());
    }
    let script = r#"$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ArtusFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  // строка вместо структуры: маршалинг struct out-параметров через [ref]
  // в PowerShell 5.1 ненадёжен — поля приходили пустыми
  public static string GetRectStr(IntPtr h) {
    RECT r;
    if (!GetWindowRect(h, out r)) return "";
    return r.Left + ";" + r.Top + ";" + r.Right + ";" + r.Bottom;
  }
  public static uint FgPid(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }
  public static string ForegroundTitle() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return "";
    var sb = new System.Text.StringBuilder(256);
    GetWindowText(fg, sb, 256);
    uint pid;
    GetWindowThreadProcessId(fg, out pid);
    return sb.ToString() + " (pid " + pid + ")";
  }
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static string ForceForeground(IntPtr h) {
    // цель уже в фокусе — ничего не нажимаем (Alt тут открыл бы меню Firefox
    // и съел следующую клавишу)
    if (GetForegroundWindow() == h) return "already";
    ShowWindow(h, 9); // SW_RESTORE: свёрнутое не сфокусировать
    // restore асинхронен: сразу после него SetForegroundWindow часто отказывает
    System.Threading.Thread.Sleep(200);
    // Alt-тап: Windows даёт право на foreground процессу, который «обработал
    // ввод» — так делают AHK/PowerToys. Меню откроется у СТАРОГО окна,
    // которое мы покидаем, — нашему «f» оно мешать не будет.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);                    // ALT down
    keybd_event(0x12, 0, 0x0002, UIntPtr.Zero);               // ALT up
    System.Threading.Thread.Sleep(60);
    IntPtr fg = GetForegroundWindow();
    // C# 5 (компилятор Add-Type в PowerShell 5.1): out _ (discard) недоступен
    uint fgPid;
    uint fgThread = (fg != IntPtr.Zero) ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint me = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != me) attached = AttachThreadInput(me, fgThread, true);
    try {
      SetForegroundWindow(h);
      if (GetForegroundWindow() == h) return "attach";
      System.Threading.Thread.Sleep(120);
      SetForegroundWindow(h);
      if (GetForegroundWindow() == h) return "attach";
      // последний рубеж 1: SwitchToThisWindow форсирует переключение
      SwitchToThisWindow(h, true);
      System.Threading.Thread.Sleep(150);
      if (GetForegroundWindow() == h) return "switch";
      // последний рубеж 2 (классика AHK): свернуть и восстановить —
      // цикл активации обходит foreground-lock
      ShowWindow(h, 6);  // SW_MINIMIZE
      System.Threading.Thread.Sleep(250);
      ShowWindow(h, 9);  // SW_RESTORE
      System.Threading.Thread.Sleep(250);
      SetForegroundWindow(h);
      return (GetForegroundWindow() == h) ? "minrestore" : "denied";
    } finally {
      if (attached) AttachThreadInput(me, fgThread, false);
    }
  }
}
'@
$p = $null
# 1) приоритет — окно в фокусе: «разверни видео» = видео, которое смотрят
# сейчас. Для siteClose (prefer_title=1) приоритета фокуса НЕТ: закрытие
# вкладки обязано пойти в окно по заголовку, иначе Ctrl+W уйдёт в чужое
# сфокусированное окно (редактор, чат) и закроет ЕГО вкладку
if ('%PREFER%' -ne '1') {
  $fg = [ArtusFocus]::GetForegroundWindow()
  if ($fg -ne [IntPtr]::Zero) {
    $fp = Get-Process -Id ([ArtusFocus]::FgPid($fg)) -ErrorAction SilentlyContinue
    if ($fp -and $fp.ProcessName -ne 'artus' -and $fp.MainWindowHandle -ne 0) {
      $p = $fp
    }
  }
}
# 2) иначе — поиск по заголовку/процессу (браузер с видео, плеер в фоне)
if (-not $p) {
  $procs = @()
  if ('%TITLE%' -ne '') {
    # по заголовку («… - YouTube», «VK Видео…»): процесс находит первого
    # попавшего firefox.exe — это мог быть экземпляр без видео
    $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '%TITLE%' }
  }
  if (-not $procs -and '%PROCESS%' -ne '') {
    # список процессов через запятую: firefox,chrome,msedge,yandex,opera…
    $procs = Get-Process -Name ('%PROCESS%'.Split(',')) -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  }
  $p = $procs | Select-Object -First 1
}
if (-not $p) { Write-Output 'not-found'; exit }
# две попытки: AttachThreadInput иногда не срабатывает с первого раза
$res = [ArtusFocus]::ForceForeground($p.MainWindowHandle)
if ($res -ne 'ok') {
  Start-Sleep -Milliseconds 250
  $res = [ArtusFocus]::ForceForeground($p.MainWindowHandle)
}
if ($res -ne 'denied') {
  # прямоугольник окна — для клика по центру (фокус в iframe-плеер);
  # $res — каким способом получен фокус (attach/switch/minrestore)
  $t = $p.MainWindowTitle
  if ($t.Length -gt 60) { $t = $t.Substring(0, 60) }
  Write-Output ('ok' + [char]9 + $res + [char]9 + $t + [char]9 + [ArtusFocus]::GetRectStr($p.MainWindowHandle))
} else {
  # кто держал фокус — для диагностики отказов (например, процесс от админа)
  Write-Output ('denied' + [char]9 + [ArtusFocus]::ForegroundTitle())
}
"#
    .replace("%PROCESS%", &process)
    .replace("%TITLE%", &title)
    .replace("%PREFER%", if prefer_title { "1" } else { "0" });
    let out = ps(&script)?;
    let mut parts = out.split('\t');
    match parts.next() {
        Some("ok") => {
            // формат: ok | способ (attach/switch/minrestore) | заголовок | L;T;R;B
            let method = parts.next().unwrap_or("?").to_string();
            let win_title = parts.next().unwrap_or("").to_string();
            let rect = parts.next().unwrap_or("");
            let mut nums = rect.split(';');
            let parse = |s: Option<&str>| -> Result<i32, String> {
                s.and_then(|v| v.parse().ok())
                    .ok_or_else(|| trf!("не удалось прочитать прямоугольник окна ({rect:?})", "failed to read the window rectangle ({rect:?})"))
            };
            let left = parse(nums.next())?;
            let top = parse(nums.next())?;
            let right = parse(nums.next())?;
            let bottom = parse(nums.next())?;
            Ok((format!("[{method}] {win_title}"), left, top, right, bottom))
        }
        Some("not-found") => Err(trf!(
            "окно не найдено (процесс «{process}», заголовок «{title}»)",
            "window not found (process “{process}”, title “{title}”)"
        )),
        Some("denied") => Err(trf!(
            "Windows не дала вывести окно на передний план (фокус держал: {})",
            "Windows would not bring the window to the foreground (focus was held by: {})",
            parts.next().unwrap_or("?")
        )),
        other => Err(trf!("фокус не переключился: {}", "focus did not switch: {}", other.unwrap_or(""))),
    }
}

/// Вывести окно на передний план: по подстроке заголовка («YouTube») или
/// имени процесса («firefox»). prefer_title=true — НЕ отдавать приоритет
/// сфокусированному окну (siteClose: Ctrl+W обязан уйти в окно по заголовку).
/// Возвращает заголовок сфокусированного окна — фронтенд пишет его в журнал.
#[tauri::command(async)]
pub async fn focus_window(
    process: Option<String>,
    title: Option<String>,
    prefer_title: Option<bool>,
) -> Result<String, String> {
    let prefer = prefer_title.unwrap_or(false);
    tokio::task::spawn_blocking(move || window_rect(process, title, prefer).map(|(t, ..)| t))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Заголовки главных окон процесса («firefox») — для siteClose без
/// управляемого Firefox: заголовок окна = заголовок активной вкладки,
/// по нему находим окно со стримом/видео и закрываем вкладку Ctrl+W.
#[tauri::command(async)]
pub async fn windows_titles(process: String) -> Result<Vec<String>, String> {
    if process.is_empty() || !process.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(tr!("укажите имя процесса (буквы/цифры)", "specify a process name (letters/digits)"));
    }
    tokio::task::spawn_blocking(move || {
        let script = format!(
            r#"Get-Process -Name '{}' -ErrorAction SilentlyContinue |
  Where-Object {{ $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' }} |
  ForEach-Object {{ $_.MainWindowTitle }}"#,
            process
        );
        let out = ps(&script)?;
        Ok(out.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Вывести окно с видео на передний план и кликнуть по его центру.
/// Клик отдаёт фокус внутрь iframe-плеера (встроенное видео): хоткеи «f» и
/// стрелки работают только после клика по плееру — иначе их перехватывает
/// родительская страница. Двойной клик по плееру YouTube — это ещё и
/// переключатель фулскрина (паузу он не трогает).
#[tauri::command(async)]
pub async fn video_click_focus(
    process: Option<String>,
    title: Option<String>,
    double_click: Option<bool>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (win_title, left, top, right, bottom) = window_rect(process, title, false)?;
        let cx = (left + right) / 2;
        // 40% высоты: у VK Видео/YouTube/страниц с iframe плеер занимает
        // верхнюю часть страницы — центр окна попадает в комментарии ниже
        let cy = top + (bottom - top) * 2 / 5;
        use enigo::{Button, Coordinate::Abs, Direction::Click};
        let _guard = MOUSE_LOCK.lock().map_err(|_| tr!("клик уже выполняется", "a click is already in progress"))?;
        let mut en = enigo()?;
        en.move_mouse(cx, cy, Abs)
            .map_err(|e| trf!("не удалось переместить мышь: {e}", "failed to move the mouse: {e}"))?;
        en.button(Button::Left, Click)
            .map_err(|e| trf!("не удалось кликнуть: {e}", "failed to click: {e}"))?;
        if double_click.unwrap_or(false) {
            // самый первый клик по кросс-доменному iframe уходит на его
            // фокусировку — двойной клик не срабатывает. Кликом выше iframe
            // уже сфокусирован; пауза > 500 мс (порог двойного клика), чтобы
            // клик-фокусировка не слиплся с последующей парой
            std::thread::sleep(std::time::Duration::from_millis(600));
            en.button(Button::Left, Click)
                .map_err(|e| trf!("не удалось кликнуть: {e}", "failed to click: {e}"))?;
            en.button(Button::Left, Click)
                .map_err(|e| trf!("не удалось кликнуть: {e}", "failed to click: {e}"))?;
            // клик-фокусировка переключал паузу — компенсирующий клик
            // возвращает состояние воспроизведения
            std::thread::sleep(std::time::Duration::from_millis(600));
            en.button(Button::Left, Click)
                .map_err(|e| trf!("не удалось кликнуть: {e}", "failed to click: {e}"))?;
        }
        Ok(trf!(
            "{win_title}; клик{} по ({cx}, {cy})",
            "{win_title}; click{} at ({cx}, {cy})",
            if double_click.unwrap_or(false) { "×2" } else { "" }
        ))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Напечатать текст в то окно, которое сейчас в фокусе.
#[tauri::command(async)]
pub fn type_text(text: String) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    let mut en = enigo()?;
    en.text(&text).map_err(|e| trf!("не удалось напечатать: {e}", "failed to type: {e}"))
}

/// Клавиатурная комбинация: зажать модификаторы, нажать клавишу, отпустить.
fn combo(
    en: &mut Enigo,
    mods: &[enigo::Key],
    key: enigo::Key,
) -> Result<(), String> {
    use enigo::{Direction::Click, Direction::Press, Direction::Release};
    for m in mods {
        en.key(*m, Press).map_err(|e| e.to_string())?;
    }
    en.key(key, Click).map_err(|e| e.to_string())?;
    for m in mods {
        en.key(*m, Release).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Прочитать выделенный текст активного окна (этап 15): сохранить старый
/// буфер → Ctrl+C → прочитать → восстановить буфер. Возвращает JSON
/// {"text": ..., "restored": bool}: restored=false — старое содержимое было
/// не текстом (картинка) или записать его не удалось; честно логируется на фронте.
#[tauri::command(async)]
pub fn read_selected(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let old = app.clipboard().read_text().ok();
    {
        let mut en = enigo()?;
        // ВАЖНО: Key::Unicode на русской раскладке падает в enigo
        // (VkKeyScanW → «key state could not be converted to u32») —
        // жмём виртуальный код клавиши: 0x43 = VK_C (этап 15, приёмка 01.11).
        combo(&mut en, &[enigo::Key::Control], enigo::Key::Other(0x43))?;
    }
    // приложению нужно время, чтобы обработать Ctrl+C и положить в буфер
    std::thread::sleep(std::time::Duration::from_millis(350));
    let text = app.clipboard().read_text().unwrap_or_default();
    let mut restored = old.is_none(); // не-текстовый буфер восстановить невозможно
    if let Some(o) = &old {
        if o != &text {
            restored = app.clipboard().write_text(o.clone()).is_ok();
        } else {
            restored = true; // буфер уже содержал ровно это — восстанавливать нечего
        }
    }
    Ok(serde_json::json!({ "text": text, "restored": restored }))
}

/// Действия над окнами:
/// minimizeAll (Win+D), minimize (Win+↓), maximize (Win+↑), close (Alt+F4),
/// next (Alt+Tab), desktopShow/desktopHide — то же Win+D.
#[tauri::command(async)]
pub fn window_action(action: String) -> Result<String, String> {
    use enigo::Key;
    let mut en = enigo()?;
    let meta = Key::Meta;
    let alt = Key::Alt;
    let res = match action.as_str() {
        // 0x44 = VK_D — Unicode('d') падает на русской раскладке (см. read_selected)
        "minimizeAll" | "desktopShow" => combo(&mut en, &[meta], Key::Other(0x44)),
        "minimize" => combo(&mut en, &[meta], Key::DownArrow),
        "maximize" => combo(&mut en, &[meta], Key::UpArrow),
        "close" => combo(&mut en, &[alt], Key::F4),
        // Ctrl+W — закрыть активную вкладку браузера (siteClose без
        // управляемого Firefox: заголовок окна = заголовок активной вкладки;
        // 0x57 = VK_W — Unicode('w') падает на русской раскладке)
        "closeTab" => combo(&mut en, &[Key::Control], Key::Other(0x57)),
        "next" => combo(&mut en, &[alt], Key::Tab),
        _ => return Err(trf!("неизвестное действие с окном: {action}", "unknown window action: {action}")),
    };
    res.map_err(|e| trf!("не удалось выполнить действие с окном: {e}", "failed to perform the window action: {e}"))?;
    Ok(String::new())
}

static MOUSE_LOCK: Mutex<()> = Mutex::new(());

/// Клик мышью по координатам экрана (сначала перемещаем).
#[tauri::command(async)]
pub fn mouse_click(x: i32, y: i32, button: Option<String>) -> Result<String, String> {
    use enigo::{Button, Direction::Click};
    let _guard = MOUSE_LOCK.lock().map_err(|_| tr!("клик уже выполняется", "a click is already in progress"))?;
    let mut en = enigo()?;
    en.move_mouse(x.max(0), y.max(0), enigo::Coordinate::Abs)
        .map_err(|e| trf!("не удалось переместить мышь: {e}", "failed to move the mouse: {e}"))?;
    let btn = match button.as_deref() {
        Some("right") => Button::Right,
        Some("middle") => Button::Middle,
        _ => Button::Left,
    };
    en.button(btn, Click).map_err(|e| trf!("не удалось кликнуть: {e}", "failed to click: {e}"))?;
    Ok(String::new())
}

/// Прокрутка: положительное значение — вверх, отрицательное — вниз.
#[tauri::command(async)]
pub fn mouse_scroll(amount: i32) -> Result<String, String> {
    let mut en = enigo()?;
    en.scroll(amount, enigo::Axis::Vertical)
        .map_err(|e| trf!("не удалось прокрутить: {e}", "failed to scroll: {e}"))?;
    Ok(String::new())
}
