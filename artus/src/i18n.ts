/**
 * Локализация интерфейса и команд (этап 33): ru | en.
 * Подход — инлайн-пары L(ру, en) вместо словаря на 300+ ключей: пары лежат
 * рядом с местом использования, опечатки в ключах исключены. Журнальные
 * detail-теги технические и не переводятся (решение при плане 33).
 */

export type Lang = "ru" | "en";

const SETTINGS_KEY = "artus.settings";

let cache: { lang: Lang; at: number } | null = null;

/** Текущий язык интерфейса (настройка uiLang). Кэш 1 с — как в registry. */
export function getLang(): Lang {
  if (cache && Date.now() - cache.at < 1000) return cache.lang;
  let lang: Lang = "ru";
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as { uiLang?: Lang };
    if (s.uiLang === "en") lang = "en";
  } catch {
    // битые настройки — по умолчанию русский
  }
  cache = { lang, at: Date.now() };
  return lang;
}

export function resetLangCache(): void {
  cache = null;
}

/** Сообщить Rust-слою текущий язык: пользовательские Ok/Err-строки команд
 *  переводятся на его стороне (tr!/trf!). Вызывать при старте и каждом
 *  переключении языка. */
export function syncBackendLang(): void {
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("set_ui_lang", { lang: getLang() }))
    .catch(() => {});
}

/** Выбрать строку по текущему языку интерфейса. */
export function L(ru: string, en: string): string {
  return getLang() === "en" ? en : ru;
}

/** Статические подписи ⚙ (index.html) → en. Ключ — текст с нормализованными
 *  пробелами. Обновляется по мере приёмки (33d, частично — v1.0.1). */
// экспорт — для i18n-приёмки в тестах (vitest): каждая статическая метка
// index.html обязана иметь перевод (правило двуязычности из AGENTS.md)
export const STATIC_EN: Record<string, string> = {
  "API-ключ для распознавания": "API key for speech recognition",
  // хоткеи (единый реестр src-tauri/src/hotkeys.rs)
  "Кликните по полю и нажмите новую клавишу, сочетание (Ctrl/Alt/Shift + клавиша) или кнопку мыши — боковую (Mouse4/Mouse5) или среднюю. Очистите поле и нажмите Enter, чтобы выключить хоткей. Работают из любого окна системы.":
    "Click a field and press a new key, a combination (Ctrl/Alt/Shift + a key), or a mouse button — the side ones (Mouse4/Mouse5) or the middle one. Clear the field and press Enter to turn the hotkey off. They work from any window in the system.",
  "Показать/скрыть окно АРТУС": "Show/hide the ARTUS window",
  "Приватный мьют (перестать слушать)": "Private mute (stop listening)",
  "Диктовка вкл/выкл": "Dictation on/off",
  "Открыть настройки (⚙)": "Open settings (⚙)",
  "Показать/скрыть чат": "Show/hide the chat",
  "Если сочетание занято другой программой — выберите свободное: конфликт честно показывается при сохранении.":
    "If a combination is taken by another program, pick a free one: the conflict is reported honestly on save.",
  "Голос ответов": "Answer voice",
  "Голос Силеро": "Silero voice",
  "Тембр локального голоса (Piper)": "Local voice (Piper)",
  "Скорость речи": "Speech rate",
  "Громкость речи": "Speech volume",
  "Микрофон": "Microphone",
  "Модель распознавания (whisper, офлайн)": "Recognition model (whisper, offline)",
  "Считать на видеокарте NVIDIA (GPU, если есть CUDA)":
    "Run on the NVIDIA GPU (CUDA, if available)",
  "Умный режим (свободная речь, локальная LLM)": "Smart mode (free speech, local LLM)",
  "Движок умного режима": "Smart mode engine",
  "Модель умного режима": "Smart mode model",
  "Город по умолчанию (для погоды)": "Default city (for weather)",
  "Папка музыки (для «включи песню …»; пусто = «Музыка» Windows)":
    "Music folder (for «play the song …»; empty = Windows Music)",
  "Home Assistant — адрес сервера (умный дом)":
    "Home Assistant — server address (smart home)",
  "Почта — IMAP/SMTP-сервер (этап 23)":
    "Email — IMAP/SMTP server (stage 23)",
  "Почта — SMTP-порт (465 TLS / 587 STARTTLS)":
    "Email — SMTP port (465 TLS / 587 STARTTLS)",
  "Почта — логин (адрес ящика)":
    "Email — user name (mailbox address)",
  "Почта — пароль приложения (не обычный пароль!)":
    "Email — app password (not the account password!)",
  "Стримы — каналы Twitch через запятую («кто стримит»)":
    "Streams — Twitch channels, comma-separated («who is streaming»)",
  "Стримы — каналы YouTube через запятую (UC… или @handle)":
    "Streams — YouTube channels, comma-separated (UC… or @handle)",
  "Twitch — Client-ID (dev.twitch.tv → приложение)":
    "Twitch — Client-ID (dev.twitch.tv → your app)",
  "Twitch — Client Secret":
    "Twitch — Client Secret",
  // заголовки групп-аккордеона настроек
  "🎙 Голос и озвучка": "🎙 Voice and speech",
  "🎤 Распознавание и микрофон": "🎤 Recognition and microphone",
  "💻 Программы и память": "💻 Programs and memory",
  "🧩 Модули и навыки": "🧩 Modules and skills",
  "🎵 Музыка": "🎵 Music",
  "🏠 Умный дом (Home Assistant)": "🏠 Smart home (Home Assistant)",
  "📧 Почта": "📧 Email",
  "📺 Стримы": "📺 Streams",
  "Голосовая активация «Артус, …» (постоянное прослушивание; пауза — хоткей мьюта, по умолчанию Ctrl+Alt+M)":
    "Wake word «Artus, …» (always listening; pause — the mute hotkey, Ctrl+Alt+M by default)",
  "Перебивание голосом: громко скажите во время ответа — АРТУС замолчит и дослушает команду":
    "Barge-in: speak loudly during an answer — ARTUS goes quiet and listens to the command",
  "Фильтр тишины и музыки (Silero VAD): в whisper идёт только речь — меньше ложных команд от радио и фонового шума":
    "Silence and music filter (Silero VAD): only speech goes to whisper — fewer false commands from radio and background noise",
  "Движок распознавания": "Recognition engine",
  "Whisper — универсальный (все языки)": "Whisper — universal (all languages)",
  "GigaAM v2 — точнее на русском, ~236 МБ": "GigaAM v2 — more accurate for Russian, ~236 MB",
  "GigaAM Multilingual — русский + английский, ~225 МБ": "GigaAM Multilingual — Russian + English, ~225 MB",
  "Ночной шёпот: с 22:00 до 8:00 отвечать автоматически тише":
    "Night whisper: from 10 PM to 8 AM answer automatically quieter",
  "Озвучивать новые уведомления Windows": "Announce new Windows notifications",
  "Проверить микрофон (скажи что-нибудь)": "Test microphone (say something)",
  "Сканировать программы для запуска («запусти Steam»)":
    "Scan installed programs («launch Steam»)",
  "Пересканировать программы": "Rescan programs",
  "Забыть выученное": "Forget learned actions",
  "Очистить постоянную память («запомни…»)": "Clear long-term memory («remember…»)",
  "Открыть папку моделей": "Open models folder",
  "Обновить список моделей": "Reload model list",
  "Открыть папку навыков": "Open skills folder",
  "Создать пример навыка": "Create sample skill",
  "Перечитать навыки": "Reload skills",
  "🧠 Умный режим": "🧠 Smart mode",
  "💻 Программы": "💻 Programs",
  "🧩 Память": "🧩 Memory",
  "⚙️ Модули (этапы 5–13)": "⚙️ Modules (stages 5–13)",
  "Сохранить": "Save",
  "Закрыть": "Close",
  "Настройки": "Settings",
  "Распознавание речи (Whisper-совместимый API)": "Speech recognition (Whisper-compatible API)",
  "Силеро — естественный голос, ударения (офлайн)": "Silero — natural voice, stress marks (offline)",
  "Piper — быстрый локальный (проще качество)": "Piper — fast local (simpler quality)",
  "Голос Джарвиса (Edge, нужен интернет)": "Jarvis voice (Edge, internet required)",
  "Без озвучки": "No voice",
  "Выключен (только команды по правилам)": "Off (rule-based commands only)",
  "Включён (свободная речь и диалог)": "On (free speech and dialogue)",
  "Встроенный (движок уже в программе)": "Built-in (engine is bundled)",
  "Ollama (если уже установлена)": "Ollama (if already installed)",
  "Медленнее (0.75×)": "Slower (0.75×)",
  "Обычная (1×)": "Normal (1×)",
  "Быстрее (1.25×)": "Faster (1.25×)",
  "Ещё быстрее (1.5×)": "Even faster (1.5×)",
  "Очень быстро (2×)": "Very fast (2×)",
  "Тихо (40%)": "Quiet (40%)",
  "Средне (70%)": "Medium (70%)",
  "Полная (100%)": "Full (100%)",
  "Серийный номер телефона (adb devices), пусто = первый":
    "Phone serial number (adb devices), empty = first",
  "Своя модель: скачайте любой GGUF (например, Qwen 3 с Hugging Face), положите в папку моделей и нажмите «Обновить список» — она появится в списке выше.":
    "Custom model: download any GGUF (e.g. Qwen 3 from Hugging Face), put it into the models folder and press «Reload model list» — it will appear above.",
  "Модель распознавания скачается автоматически при сохранении, если её нет. Отсутствующая модель CUDA-режима откатится на процессор.":
    "The recognition model downloads automatically on save if missing. A missing CUDA-mode model falls back to the CPU.",
  "Пользовательские навыки — TOML-файлы: фраза-триггер → шаги каталога.":
    "Custom skills are TOML files: trigger phrase → catalog steps.",
  "👍 под ответами и «молодец» голосом — запоминают действия; выученное выполняется мгновенно, без модели":
    "👍 under replies and a spoken «well done» memorize actions; learned ones run instantly, without the model",
  "Свои команды — свои фразы-триггеры с набором действий (создаются голосом или в ⚙)":
    "My commands — custom trigger phrases with action sets (created by voice or in ⚙)",
  "Создаются голосом в умном режиме: «запомни команду „работа“: открой почту и погоду».":
    "Created by voice in smart mode: «remember the command „work“: open mail and weather».",
  "Громкость шёпота": "Whisper volume",
  "Телефон по Wi-Fi — сопряжение (адрес и код с экрана «Сопряжение устройства с кодом»)":
    "Phone over Wi-Fi — pairing (address and code from the «Pair device with code» screen)",
  "Код сопряжения (6 цифр)": "Pairing code (6 digits)",
  "Сопрячь": "Pair",
  "Подключить": "Connect",
  "Телефон по Wi-Fi — подключение (адрес с экрана «Беспроводная отладка»)":
    "Phone over Wi-Fi — connect (address from the «Wireless debugging» screen)",
  "Язык интерфейса / Interface language": "Interface language",
  "📱 Пульт с телефона": "📱 Phone remote",
  "📞 Пульт с телефона": "📞 Phone remote",
  "📱 Телефон и город": "📱 Phone & city",
  "💎 Свои команды": "💎 My commands",
  "🗣 Свои команды": "🗣 My commands",
  "📚 Библиотека документов": "📚 Document library",
  // Диалог разрешения на сканирование (permissionDialog)
  "Разрешить сканирование программ?": "Allow program scanning?",
  "Разрешить": "Allow",
  "Не сейчас": "Not now",
  // Окно справки (helpPanel)
  "АРТУС — что я умею": "ARTUS — what I can do",
  "🖥 ПК": "🖥 PC",
  "📺 Видео голосом": "📺 Video by voice",
  "📱 Телефон (через ADB)": "📱 Phone (via ADB)",
  "🧩 Модули": "🧩 Modules",
  "⌨ Горячие клавиши": "⌨ Hotkeys",
  // Настройки: пульт и библиотека
  "🎙 Речь и голос": "🎙 Speech and voice",
  "Включить / выключить пульт": "Toggle phone remote",
  "Открыть папку библиотеки": "Open library folder",
  "Переиндексировать": "Reindex",
  "Пульт выключен.": "Remote is off.",
  "Библиотека не индексирована.": "Library is not indexed.",
  // Голоса Silero
  "Baya — женский, спокойный": "Baya — female, calm",
  "Xenia — женский, мягкий": "Xenia — female, gentle",
  "Kseniya — женский, бодрый": "Kseniya — female, lively",
  "Eugene — мужской": "Eugene — male",
  "Aidar — мужской, низкий": "Aidar — male, deep",
  // Модели распознавания
  "Small — быстрая, ~470 МБ (рекомендуется)": "Small — fast, ~470 MB (recommended)",
  "Base — самая быстрая, ~142 МБ": "Base — fastest, ~142 MB",
  "Medium — точнее, ~1.5 ГБ": "Medium — more accurate, ~1.5 GB",
  "Large-v3 Turbo — самая точная, ~1.6 ГБ": "Large-v3 Turbo — most accurate, ~1.6 GB",
  // Модели умного режима
  "Qwen 1.5B — быстрая, ~1.1 ГБ": "Qwen 1.5B — fast, ~1.1 GB",
  "Qwen 4B (2507) — умная и быстрая, ~2.4 ГБ (рекомендуется)":
    "Qwen 4B (2507) — smart and fast, ~2.4 GB (recommended)",
  "Qwen 3B (старое поколение) — ~2 ГБ": "Qwen 3B (older generation) — ~2 GB",
};

/** Оригиналы текстовых узлов — чтобы переключение ru↔en было обратимым. */
const ORIGINALS = new WeakMap<Text, string>();

const OVERLAY_EN: Record<string, string> = {
  input: "Type or say a command…",
  confirmYes: "Yes",
  confirmNo: "Cancel",
  statusLine: "personal assistant · ready",
};
const OVERLAY_RU: Record<string, string> = {
  input: "Скажите или напишите команду…",
  confirmYes: "Да",
  confirmNo: "Отмена",
  statusLine: "личный ассистент · готов",
};

/** Применить статические тексты DOM под текущий язык — В ОБЕ СТОРОНЫ
 *  (переключение обратно на русский восстанавливает оригиналы). */
export function applyStaticI18n(root: ParentNode = document): void {
  const en = getLang() === "en";
  // регистронезависимый поиск: заголовки секций капсом через CSS
  const lower = Object.fromEntries(Object.entries(STATIC_EN).map(([k, v]) => [k.toLowerCase(), v]));
  const walk = (el: Element): void => {
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        if (!ORIGINALS.has(textNode)) ORIGINALS.set(textNode, textNode.textContent ?? "");
        const orig = ORIGINALS.get(textNode) ?? "";
        const key = orig.replace(/\s+/g, " ").trim().toLowerCase();
        if (!key) continue;
        const translated = en ? lower[key] : null; // ru — оригинал
        textNode.textContent = translated ?? orig;
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        walk(node as Element);
      }
    }
  };
  root.querySelectorAll("label, h1, h2, h3, summary, button, p.hint, option").forEach(walk);
  // точечные элементы оверлея (по id): input — placeholder, статус — префикс до «·»
  const byId = (id: string): HTMLElement | null => document.getElementById(id);
  const input = byId("input") as HTMLInputElement | null;
  if (input) input.placeholder = en ? OVERLAY_EN.input : OVERLAY_RU.input;
  const yes = byId("confirmYes");
  if (yes) yes.textContent = en ? OVERLAY_EN.confirmYes : OVERLAY_RU.confirmYes;
  const no = byId("confirmNo");
  if (no) no.textContent = en ? OVERLAY_EN.confirmNo : OVERLAY_RU.confirmNo;
  const status = byId("statusLine");
  if (status) {
    // суффикс после «·» сохраняем вместе с разделителем: раньше slice(1)
    // съедал «·» и на EN было «personal assistant готов»
    const raw = status.textContent ?? "";
    const idx = raw.indexOf("·");
    const suffix = idx >= 0 ? ` · ${raw.slice(idx + 1).trim()}` : " · готов";
    status.textContent = (en ? "personal assistant" : "личный ассистент") + suffix;
  }
}
