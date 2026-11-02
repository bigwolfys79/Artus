//! Индекс установленных программ: ярлыки меню «Пуск» + приложения UWP.
//! Сканирование выполняется только с явного разрешения пользователя (settings.json).

use serde::Serialize;
use std::path::PathBuf;

use crate::util::{data_dir, ps};
use crate::{tr, trf};

const MIN_SCORE: u32 = 70; // автозапуск без вопросов
const SUGGEST_SCORE: u32 = 50; // ниже — предложить варианты списком

#[derive(Serialize, Clone, serde::Deserialize)]
pub struct AppEntry {
    pub name: String,
    /// "lnk" — ярлык меню Пуск, "uwp" — приложение Windows Store
    pub kind: String,
    pub path: String,
}

#[derive(Serialize)]
pub struct ScoredApp {
    #[serde(flatten)]
    pub entry: AppEntry,
    pub score: u32,
}

// ── Разрешение на сканирование ─────────────────────────────────

fn settings_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("settings.json")
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct StoredSettings {
    #[serde(default)]
    apps_scan_allowed: Option<bool>,
}

fn read_stored(app: &tauri::AppHandle) -> StoredSettings {
    std::fs::read_to_string(settings_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_stored(app: &tauri::AppHandle, s: &StoredSettings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    // атомарно: temp + rename, чтобы параллельные окна не оставили обрезанный файл
    let tmp = settings_path(app).with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, settings_path(app)).map_err(|e| e.to_string())
}

/// read-modify-write settings.json должен быть атомарным: два окна
/// (настройки + главное) могли затереть изменения друг друга.
fn settings_lock() -> &'static std::sync::Mutex<()> {
    static L: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    L.get_or_init(|| std::sync::Mutex::new(()))
}

#[tauri::command]
pub fn get_apps_permission(app: tauri::AppHandle) -> Option<bool> {
    read_stored(&app).apps_scan_allowed
}

#[tauri::command(async)]
pub fn set_apps_permission(app: tauri::AppHandle, allowed: bool) -> Result<usize, String> {
    let _g = settings_lock().lock().map_err(|_| tr!("настройки заняты", "settings are busy"))?;
    let mut s = read_stored(&app);
    s.apps_scan_allowed = Some(allowed);
    write_stored(&app, &s)?;
    if allowed {
        // Возвращаем размер собранного индекса для подтверждения в интерфейсе.
        let apps = scan_and_cache(&app)?;
        return Ok(apps.len());
    }
    Ok(0)
}

// ── Сканирование ────────────────────────────────────────────────

fn cache_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("apps.json")
}

#[derive(serde::Serialize, serde::Deserialize)]
struct AppsCache {
    scanned_at: u64,
    apps: Vec<AppEntry>,
}

fn start_menu_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        roots.push(PathBuf::from(appdata).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    if let Ok(programdata) = std::env::var("PROGRAMDATA") {
        roots.push(PathBuf::from(programdata).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    roots
}

fn collect_lnks(dir: &std::path::Path, out: &mut Vec<AppEntry>, depth: u32) {
    if depth > 6 || out.len() > 1500 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_lnks(&path, out, depth + 1);
        } else if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("lnk")) {
            let name = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(AppEntry {
                name,
                kind: "lnk".into(),
                path: path.to_string_lossy().to_string(),
            });
        }
    }
}

fn scan_and_cache(app: &tauri::AppHandle) -> Result<Vec<AppEntry>, String> {
    let mut apps: Vec<AppEntry> = Vec::new();

    // Ярлыки меню Пуск (пользователь + все пользователи)
    for root in start_menu_roots() {
        collect_lnks(&root, &mut apps, 0);
    }

    // UWP-приложения через Get-StartApps
    if let Ok(json) = ps(
        "@(Get-StartApps | Where-Object { $_.AppID -match '^[A-Za-z0-9.]+!' }) | ConvertTo-Json -Compress",
    ) {
        let parse = |v: serde_json::Value| -> Vec<AppEntry> {
            let items: Vec<serde_json::Value> = match v {
                arr @ serde_json::Value::Array(_) => {
                    match arr {
                        serde_json::Value::Array(a) => a,
                        _ => unreachable!(),
                    }
                }
                other => vec![other],
            };
            items
                .into_iter()
                .filter_map(|it| {
                    let name = it.get("Name")?.as_str()?.trim().to_string();
                    let app_id = it.get("AppID")?.as_str()?.trim().to_string();
                    if name.is_empty() || app_id.is_empty() {
                        return None;
                    }
                    Some(AppEntry { name, kind: "uwp".into(), path: app_id })
                })
                .collect()
        };
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&json) {
            apps.extend(parse(v));
        }
    }

    // Фильтр мусора и дедупликация (предпочитаем ярлыки)
    let junk = ["uninstall", "удален", "деинсталл", "readme", "documentation", "справка", "руководство"];
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut deduped: Vec<AppEntry> = Vec::new();
    for a in apps {
        let lower = a.name.to_lowercase();
        if a.name.len() < 2 || junk.iter().any(|j| lower.contains(j)) {
            continue;
        }
        match seen.get(&lower) {
            Some(&i) => {
                if a.kind == "lnk" {
                    deduped[i] = a;
                }
            }
            None => {
                seen.insert(lower, deduped.len());
                deduped.push(a);
            }
        }
    }
    deduped.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let cache = AppsCache {
        scanned_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        apps: deduped,
    };
    std::fs::write(cache_path(app), serde_json::to_string(&cache).unwrap_or_default())
        .map_err(|e| e.to_string())?;
    Ok(cache.apps)
}

fn load_cache(app: &tauri::AppHandle) -> Option<AppsCache> {
    let raw = std::fs::read_to_string(cache_path(app)).ok()?;
    serde_json::from_str(&raw).ok()
}

#[tauri::command(async)]
pub fn scan_apps(app: tauri::AppHandle) -> Result<Vec<AppEntry>, String> {
    let s = read_stored(&app);
    if s.apps_scan_allowed != Some(true) {
        return Err("SCAN_NOT_ALLOWED".into());
    }
    scan_and_cache(&app)
}

#[tauri::command]
pub fn list_apps(app: tauri::AppHandle, offset: Option<usize>) -> Result<Vec<String>, String> {
    let s = read_stored(&app);
    if s.apps_scan_allowed != Some(true) {
        return Err("SCAN_NOT_ALLOWED".into());
    }
    let cache = load_cache(&app).map(|c| c.apps).unwrap_or_default();
    Ok(cache
        .into_iter()
        .skip(offset.unwrap_or(0))
        .take(80)
        .map(|a| a.name)
        .collect())
}

/// Все названия программ из кэша разом — для подсказки LLM.
/// Без разрешения на сканирование отдаём пустой список (не ошибку).
#[tauri::command]
pub fn apps_names(app: tauri::AppHandle) -> Vec<String> {
    let s = read_stored(&app);
    if s.apps_scan_allowed != Some(true) {
        return vec![];
    }
    load_cache(&app)
        .map(|c| c.apps.into_iter().map(|a| a.name).collect())
        .unwrap_or_default()
}

// ── Нечёткое сопоставление ──────────────────────────────────────

fn levenshtein(a: &[char], b: &[char]) -> usize {
    let (n, m) = (a.len(), b.len());
    let mut prev: Vec<usize> = (0..=m).collect();
    let mut cur = vec![0usize; m + 1];
    for i in 1..=n {
        cur[0] = i;
        for j in 1..=m {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[m]
}

/// Русская → латиница, чтобы «стим» находил Steam, а «хром» — Chrome.
fn translit(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        let t = match c {
            'а' => "a", 'б' => "b", 'в' => "v", 'г' => "g", 'д' => "d", 'е' => "e",
            'ё' => "e", 'ж' => "zh", 'з' => "z", 'и' => "i", 'й' => "y", 'к' => "k",
            'л' => "l", 'м' => "m", 'н' => "n", 'о' => "o", 'п' => "p", 'р' => "r",
            'с' => "s", 'т' => "t", 'у' => "u", 'ф' => "f", 'х' => "h", 'ц' => "ts",
            'ч' => "ch", 'ш' => "sh", 'щ' => "sch", 'ъ' => "", 'ы' => "y", 'ь' => "",
            'э' => "e", 'ю' => "yu", 'я' => "ya",
            other => {
                out.push(other);
                continue;
            }
        };
        out.push_str(t);
    }
    out
}

/// Схлопывание гласных: сравниваем костяк согласных («стим»→"stam" ≈ "steam"→"staam").
fn fold_vowels(s: &str) -> String {
    s.chars()
        .map(|c| if "aeiouy".contains(c) { 'a' } else { c })
        .collect()
}

/// Все ли символы a идут в b по порядку (подпоследовательность)?
fn is_subsequence(a: &str, b: &str) -> bool {
    let mut it = b.chars();
    for ca in a.chars() {
        if !it.any(|cb| cb == ca) {
            return false;
        }
    }
    true
}

/// Варианты написания: оригинал, транслит, нормализация w→v («ворд» = «word»).
fn name_variants(s: &str) -> Vec<String> {
    let lower = s.trim().to_lowercase();
    let t = translit(&lower);
    vec![lower, t.clone(), t.replace('w', "v")]
}

/// Слова названия без пунктуации («Solitaire & Casual Games» → ["solitaire","casual","games"]).
fn name_words(s: &str) -> Vec<String> {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned.split_whitespace().map(String::from).collect()
}

fn score(query: &str, name: &str) -> u32 {
    let q0 = query.trim().to_lowercase();
    let n0 = name.trim().to_lowercase();
    if q0.is_empty() || n0.is_empty() {
        return 0;
    }
    let q_variants = name_variants(&q0);
    let n_variants = name_variants(&n0);
    let mut best = 0u32;

    let mut check = |q: &str, cand: &str, weight: u32| {
        if q.is_empty() {
            return;
        }
        if cand == q {
            best = best.max(100 + weight);
        } else if q.chars().count() >= 3 && fold_vowels(q) == fold_vowels(cand) {
            // «стим» и "steam" сжимаются до одного костяка "stm" — уверенное совпадение
            best = best.max(90 + weight);
        } else if cand.starts_with(q) {
            best = best.max(92 + weight);
        } else if cand.contains(q) {
            best = best.max(78 + weight);
        } else if q.chars().count() >= 3
            && cand.chars().count() <= q.chars().count() + 8
            && is_subsequence(q, cand)
        {
            // «телега» → telega ⊂ telegram; опечатки в середине
            best = best.max(76 + weight);
            } else if q.chars().count() >= 3 && cand.chars().count() <= q.chars().count() + 3 {
                // костяк согласных только при БЛИЗКОЙ длине; «игру» не должно ловить
                // "registry" (гласные схлопнуты — слишком рыхло). Ниже MIN_SCORE:
                // «стим» не должен автозапускать "Nsight Systems" — только предлагать.
                let qf = fold_vowels(q);
                let cf = fold_vowels(cand);
                if is_subsequence(&qf, &cf) {
                    best = best.max(66 + weight);
                }
            }
    };

    for q in q_variants.iter().map(String::as_str) {
        // полное имя и его вариации
        for cand in n_variants.iter().map(String::as_str) {
            check(q, cand, 0);
        }
        // отдельные слова длинных названий: «солитер» → "solitaire" из
        // "Solitaire & Casual Games" (полное имя слишком длинное для подпоследовательности)
        for word in name_words(&n0) {
            for wv in name_variants(&word) {
                check(q, wv.as_str(), 2);
            }
        }
    }
    // пользователь сказал больше слов («гугл хром») — совпадение по слову.
    // Общие слова («сайт», «программу») именами не являются: без фильтра
    // «открой сайт твич» находило ярлык «Сайт NTLite в Интернете»
    const STOP_WORDS: &[&str] = &[
        "сайт", "сайта", "сайту", "сайтом", "сайте",
        "программу", "программа", "программы", "программе",
        "приложение", "приложения", "приложение",
    ];
    for word in q0.split_whitespace() {
        if STOP_WORDS.contains(&word) {
            continue;
        }
        for wv in name_variants(word) {
            if wv.len() >= 4 {
                for cand in n_variants.iter() {
                    if cand.starts_with(wv.as_str()) {
                        best = best.max(82);
                    }
                }
            }
        }
    }
    // близкие по написанию имена (levenshtein): «плеер» ≈ «player» —
    // даёт оценку в зоне «предложить варианты», но не автозапуска
    if best < SUGGEST_SCORE {
        for q in q_variants.iter() {
            for cand in n_variants.iter() {
                let d = levenshtein(&q.chars().collect::<Vec<_>>(), &cand.chars().collect::<Vec<_>>());
                let max_len = q.chars().count().max(cand.chars().count()) as f32;
                if max_len == 0.0 {
                    continue;
                }
                let ratio = 1.0 - d as f32 / max_len;
                if ratio >= 0.6 {
                    best = best.max((50.0 + (ratio - 0.6) * 50.0) as u32);
                }
            }
        }
    }
    best.min(100)
}

/// Поиск по индексу: топ-N подходящих программ.
#[tauri::command]
pub fn search_apps(app: tauri::AppHandle, query: String, limit: Option<usize>) -> Result<Vec<ScoredApp>, String> {
    let s = read_stored(&app);
    if s.apps_scan_allowed != Some(true) {
        return Err("SCAN_NOT_ALLOWED".into());
    }
    let cache = load_cache(&app).map(|c| c.apps).unwrap_or_default();
    let mut scored: Vec<ScoredApp> = cache
        .into_iter()
        .map(|entry| {
            let sc = score(&query, &entry.name);
            ScoredApp { entry, score: sc }
        })
        .filter(|s| s.score >= SUGGEST_SCORE)
        .collect();
    scored.sort_by(|a, b| b.score.cmp(&a.score));
    scored.truncate(limit.unwrap_or(8));
    Ok(scored)
}

#[derive(Serialize)]
pub struct LaunchOutcome {
    /// "launched" — запустил; "options" — неоднозначно, предложил варианты; "not_found"
    pub status: String,
    pub message: String,
    pub options: Vec<AppEntry>,
}

fn launch_entry(entry: &AppEntry) -> Result<String, String> {
    match entry.kind.as_str() {
        "uwp" => {
            std::process::Command::new("explorer")
                .arg(format!("shell:appsFolder\\{}", entry.path))
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(trf!("Запускаю {} (приложение Windows)", "Launching {} (Windows app)", entry.name))
        }
        _ => {
            // путь передаём как есть: std сам закавычит аргумент с пробелами
            crate::util::open_in_shell(&entry.path).map_err(|e| e.to_string())?;
            Ok(trf!("Запускаю {}", "Launching {}", entry.name))
        }
    }
}

/// Запуск выбранного пользователем варианта из списка предложений.
#[tauri::command]
pub fn launch_app(kind: &str, path: &str, name: &str) -> Result<String, String> {
    if path.trim().is_empty() || name.trim().is_empty() {
        return Err(tr!("пустые параметры запуска", "empty launch parameters"));
    }
    // path приходит с фронта и уходит в запуск: принимаем только UWP-идентификатор
    // (буквы/цифры/точки/дефисы) или абсолютный путь без метасимволов
    if kind == "uwp" {
        if !path.chars().all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_')) {
            return Err(tr!("некорректный идентификатор приложения", "invalid app identifier"));
        }
    } else {
        // ярлык/путь: обязан быть путём, а не произвольной командной строкой
        if !(path.contains('\\') || path.contains('/')) || path.contains('"') {
            return Err(tr!("некорректный путь к программе", "invalid program path"));
        }
    }
    let entry = AppEntry {
        name: name.to_string(),
        kind: if kind == "uwp" { "uwp".into() } else { "lnk".into() },
        path: path.to_string(),
    };
    launch_entry(&entry)
}

/// Умный запуск: уверенное совпадение — сразу запускаем; неоднозначное —
/// предлагаем варианты; полного совпадения нет — честно говорим об этом.
#[tauri::command]
pub fn open_app_smart(name: &str, app: tauri::AppHandle) -> Result<LaunchOutcome, String> {
    let s = read_stored(&app);
    if s.apps_scan_allowed != Some(true) {
        // Сканирование запрещено — старое поведение: системные + запуск как есть.
        return crate::pc::open_app(name).map(|message| LaunchOutcome {
            status: "launched".into(),
            message,
            options: Vec::new(),
        });
    }

    let cache = load_cache(&app).map(|c| c.apps).unwrap_or_default();
    let mut scored: Vec<(u32, &AppEntry)> = cache
        .iter()
        .map(|entry| (score(name, &entry.name), entry))
        .filter(|(sc, _)| *sc >= SUGGEST_SCORE)
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0));

    if let Some((top_score, top_entry)) = scored.first() {
        if *top_score >= MIN_SCORE {
            let message = launch_entry(top_entry)?;
            return Ok(LaunchOutcome {
                status: "launched".into(),
                message,
                options: Vec::new(),
            });
        }
        // Неоднозначно: показываем до 5 вариантов и ждём выбора.
        // Но если вариант всего один — это и есть ответ, запускаем без вопросов.
        if scored.len() == 1 {
            let message = launch_entry(scored[0].1)?;
            return Ok(LaunchOutcome {
                status: "launched".into(),
                message,
                options: Vec::new(),
            });
        }
        let options: Vec<AppEntry> = scored
            .iter()
            .take(5)
            .map(|(_, e)| (*e).clone())
            .collect();
        return Ok(LaunchOutcome {
            status: "options".into(),
            message: trf!(
                "Нашёл несколько похожих программ для «{name}». Какую запустить?",
                "Found several similar programs for “{name}”. Which one should I run?"
            ),
            options,
        });
    }

    // По индексу совсем промахнулись: пробуем системные имена, но НЕ запускаем
    // вслепую — это роняет диалог «Windows cannot find» пользователю на экран.
    match crate::pc::open_app_known(name) {
        Ok(message) => Ok(LaunchOutcome {
            status: "launched".into(),
            message,
            options: Vec::new(),
        }),
        Err(_) => Ok(LaunchOutcome {
            status: "not_found".into(),
            message: trf!(
                "Не нашёл программу «{name}» в меню «Пуск». Скажите «список программ» или попробуйте другое название.",
                "Could not find the program “{name}” in the Start menu. Say “program list” or try a different name."
            ),
            options: Vec::new(),
        }),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn fuzzy_scores() {
        assert!(super::score("стим", "Steam") >= 65);
        assert!(super::score("хром", "Google Chrome") >= 65);
        assert!(super::score("телега", "Telegram") >= 65);
        assert!(super::score("steam", "Steam") == 100);
        assert!(super::score("блокнот", "Блокнот") == 100);
        assert!(super::score("ворд", "Word") >= 65);
        assert!(super::score("zzz", "Steam") < 65);
        assert!(super::score("хата", "Steam") < 65);
        // длинные названия не должны ловиться короткой «подпоследовательностью»
        assert!(super::score("ворд", "Developer Command Prompt for VS") < 65);
        // и «игра» не должна превращаться в Registry Editor через костяк согласных
        assert!(super::score("игру", "Registry Editor") < 65);
        // но отдельное слово длинного названия — должно: «Солитер» в Пуске
        // называется "Solitaire & Casual Games"
        assert!(super::score("солитер", "Solitaire & Casual Games") >= 65);
        // «открой сайт твич»: слово «сайт» — не имя программы, ярлык
        // «Сайт NTLite в Интернете» не должен даже предлагаться
        assert!(super::score("сайт твич", "Сайт NTLite в Интернете") < 50);
        assert!(super::score("сайт твич", "NTLite") < 50);
    }

    #[test]
    fn subsequence_basics() {
        assert!(super::is_subsequence("stam", "staam"));
        assert!(!super::is_subsequence("zzz", "steam"));
        assert_eq!(super::fold_vowels("steam"), "staam");
    }
}
