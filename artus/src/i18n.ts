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

/** Выбрать строку по текущему языку интерфейса. */
export function L(ru: string, en: string): string {
  return getLang() === "en" ? en : ru;
}

/** Статические подписи ⚙ (index.html) → en. Ключ — текст с нормализованными
 *  пробелами. Обновляется по мере приёмки (33d, частично — v1.0.1). */
const STATIC_EN: Record<string, string> = {
  "API-ключ для распознавания": "API key for speech recognition",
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
  "Голосовая активация «Артус, …» (постоянное прослушивание; пауза — Ctrl+Alt+M)":
    "Wake word «Artus, …» (always listening; pause — Ctrl+Alt+M)",
  "Перебивание голосом: громко скажите во время ответа — АРТУС замолчит и дослушает команду":
    "Barge-in: speak loudly during an answer — ARTUS goes quiet and listens to the command",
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
  const walk = (el: Element): void => {
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        if (!ORIGINALS.has(textNode)) ORIGINALS.set(textNode, textNode.textContent ?? "");
        const orig = ORIGINALS.get(textNode) ?? "";
        const key = orig.replace(/\s+/g, " ").trim();
        if (!key) continue;
        const translated = en ? STATIC_EN[key] : null; // ru — оригинал
        textNode.textContent = translated ?? orig;
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        walk(node as Element);
      }
    }
  };
  root.querySelectorAll("label, h1, h2, h3, button, p.hint").forEach(walk);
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
    const suffix = (status.textContent ?? "").includes("·")
      ? (status.textContent ?? "").split("·").slice(1).join("·")
      : " · готов";
    status.textContent = (en ? "personal assistant" : "личный ассистент") + suffix;
  }
}
