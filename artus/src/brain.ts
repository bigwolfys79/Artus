/**
 * Мозг АРТУСА: превращает фразу пользователя в намерение (intent).
 * Работает локально, без интернета и LLM — на правилах и регулярках.
 */

import { L } from "./i18n";

export type Kind =
  | "greet" | "help" | "time" | "date" | "unknown"
  | "showChat" | "hideChat" | "openSettings" | "openHelp" | "closeHelp" | "overlayPass"   // интерфейс АРТУСа
  | "openApp" | "openUrl" | "search" | "weather"
  | "volume" | "volumeSet" | "volumeDelta" | "brightness" | "screenshot"
  | "media"
  | "processes" | "kill" | "power" | "sysinfo"
  | "reminder" | "note" | "notes"
  | "findFile" | "delete" | "openPath" | "listDir"
  | "phoneStatus" | "phoneCall" | "phoneSms" | "phoneOpenApp"
  | "phoneScreen" | "phoneShot" | "phonePkgs"
  | "phoneFind"                                  // 28: «найди телефон» (USB/adb)
  | "clipboardWrite" | "clipboardRead"
  | "listApps" | "rescanApps" | "nextApps" | "clearLog"
  | "log" | "clear" | "chat" | "forget" | "like" | "dislike" | "exit"
  | "ytPlay" | "ytNext" | "twitchPick"            // «включи музыку на ютубе» + «следующий» + выбор канала Twitch
  | "siteClose"                                   // «закрой вкладку/стрим/канал на твиче/ютубе»
  | "excelWrite" | "excelRead" | "excelSheets" | "excelSave"  // Excel через COM
  // Этапы 5–13 (модули/skills)
  | "remember" | "recall" | "forgetFacts"       // 5: постоянная память
  | "chain"                                      // 6/8/11: цепочки шагов
  | "dictationStart" | "dictationStop"           // 7: диктовка
  | "saveCommand" | "myCommands" | "delCommand"  // 8: свои команды
  | "alarm" | "myAlarms" | "delAlarm"            // 13: будильники
  | "routine" | "myRoutines" | "delRoutine"      // 13: рутины по времени
  | "repeatReminder"                             // 13: «напоминай каждый час»
  | "winAction" | "mouseClick" | "mouseScroll"   // 12: окна и мышь
  | "searchDocs" | "docsStatus" | "reindexDocs"  // 9: библиотека
  | "remoteMic"                                  // 10: пульт с телефона
  | "wordWrite" | "wordRead" | "wordCreate"      // Word через COM
  | "wordSave" | "wordSaveAs" | "wordStats"
  | "excelReadRange" | "excelWriteRange"         // Excel: расширение
  | "excelCreate" | "excelAddSheet" | "excelRenameSheet"
  | "excelAppendRow" | "excelExportCsv"
  | "browserOpen" | "browserTabs" | "browserCloseTab"   // Firefox (BiDi)
  | "browserSwitchTab" | "browserReadPage" | "browserSummarize"
  | "browserReadAloud" | "browserType" | "browserPressKey"
  | "browserVideo" | "browserCloseBrowser"
  | "tabMute"                                     // звук вкладки без фокусировки
  | "webAnswer" | "currencyRate"                 // ответы из интернета голосом
  | "briefing"                                   // 14: проактивная сводка
  | "voiceVolume"                                // 18: громкость голоса (шёпот)
  | "sysDisk" | "sysTemp" | "sysStatus"          // 22: контроль системы
  | "delayedPower"                               // 22: выключение/перезагрузка через N минут
  | "screenText" | "readSelected"                // 15: экран — OCR и выделенный текст
  | "translateSelected" | "explainSelected"      // 15: выделенное — перевод/объяснение
  | "notifsRead" | "notifsMode"                 // 16: уведомления Windows
  | "translateText"                             // 24: переводчик с явным текстом
  | "clipboardShow" | "clipboardSummary"        // 25: буфер обмена — показать
  | "clipboardTranslate" | "clipboardExplain"   // 25: буфер — перевод/объяснение
  | "answerLang"                                 // 32: язык ответов
  | "clickByText"                                // 27: клик по надписи (OCR-координаты)
  | "musicPlay" | "musicNext" | "musicStatus"   // 21: локальная музыка
  | "musicRescan" | "radioPlay" | "radioAdd"    // 21: библиотека и радио-закладки
  | "radioStop" | "radioNext" | "radioPrev" | "radioNow"   // 40: интернет-радио (radiopotok)
  | "radioList" | "radioRefresh" | "radioVolume"           // 40: каталог и громкость радио
  | "hassList" | "hassToggle"                   // 20: умный дом Home Assistant
  | "hassScene" | "hassClimate" | "hassSensor"  // 20: сцены, климат, сенсоры
  | "mailUnread" | "mailSend"                  // 23: почта — чтение/отправка
  | "streamsWho" | "streamsCheck"              // 36: кто стримит (Twitch/YouTube)
  | "runShell" | "uninstallApp";               // 39: обслуживание — whitelist-ops и удаление программ

/** Все известные имена действий — для валидации навыков и схемы LLM. */
export const CORE_ACTIONS: ReadonlySet<string> = new Set<string>([
  "openApp", "openUrl", "search", "weather", "volume", "volumeSet", "volumeDelta",
  "brightness", "screenshot", "media", "processes", "kill", "power", "sysinfo",
  "reminder", "note", "notes", "findFile", "delete", "openPath", "listDir",
  "phoneStatus", "phoneCall", "phoneSms", "phoneOpenApp", "phoneScreen", "phoneShot",
  "phonePkgs", "clipboardWrite", "clipboardRead", "listApps", "exit",
]);

export interface Intent {
  kind: Kind;
  params: Record<string, string | number | boolean>;
  /** Шаги цепочки (kind: "chain") — этапы 6/8/11. */
  steps?: Intent[];
  /** Текст для строки подтверждения (опасные действия). */
  confirm?: string;
  /** Немедленный ответ ассистента. */
  reply: string;
}

const NUM_WORDS: Record<string, number> = {
  "ноль": 0, "один": 1, "одну": 1, "два": 2, "две": 2, "три": 3, "четыре": 4, "пять": 5,
  "шесть": 6, "семь": 7, "восемь": 8, "девять": 9, "десять": 10,
  "одиннадцать": 11, "двенадцать": 12, "тринадцать": 13, "четырнадцать": 14,
  "пятнадцать": 15, "шестнадцать": 16, "семнадцать": 17, "восемнадцать": 18,
  "девятнадцать": 19, "двадцать": 20, "тридцать": 30, "сорок": 40, "пятьдесят": 50,
  "шестьдесят": 60, "семьдесят": 70, "восемьдесят": 80, "девяносто": 90, "сто": 100,
};

function parseNumber(word: string): number | null {
  if (/^\d+$/.test(word)) return parseInt(word, 10);
  const parts = word.split(" ").filter(Boolean);
  let total = 0;
  for (const p of parts) {
    const n = NUM_WORDS[p];
    if (n === undefined) return null;
    total += n;
  }
  return total > 0 ? total : null;
}

function parseDuration(text: string): number | null {
  const m = text.match(
    /(\d+|[а-яё ]+?)\s*(секунд[а-яё]*|минут[а-яё]*|час[а-яё]*)/i,
  );
  if (!m) return null;
  const n = parseNumber(m[1].trim());
  if (n === null || n <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith("сек")) return n * 1000;
  if (unit.startsWith("мин")) return n * 60_000;
  return n * 3_600_000;
}

function isUrl(s: string): boolean {
  // \w не знает кириллицу — а «ютуб.com» тоже адрес, браузер сам разберётся с IDN
  return /^https?:\/\//i.test(s) || /^[a-zа-яё0-9-]+(\.[a-zа-яё0-9-]+)+(\/\S*)?$/i.test(s);
}

// «открой сайт твич» — назвали сайт словами, домен знаем сами
const KNOWN_SITES: Record<string, string> = {
  "ютуб": "https://www.youtube.com", "ютюб": "https://www.youtube.com",
  "youtube": "https://www.youtube.com",
  "твич": "https://www.twitch.tv", "twitch": "https://www.twitch.tv",
  "вк": "https://vk.com", "вконтакте": "https://vk.com", "vk": "https://vk.com",
  "википедия": "https://ru.wikipedia.org", "wikipedia": "https://ru.wikipedia.org",
  "гугл": "https://www.google.com", "google": "https://www.google.com",
  "яндекс": "https://ya.ru", "yandex": "https://ya.ru",
  "кинопоиск": "https://www.kinopoisk.ru",
  "гитхаб": "https://github.com", "github": "https://github.com",
  "реддит": "https://www.reddit.com", "reddit": "https://www.reddit.com",
  "телеграм": "https://web.telegram.org", "telegram": "https://web.telegram.org",
};

// Русская → латиница: ник канала Twitch набирают латиницей
const RU_LAT: Record<string, string> = {
  "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
  "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
  "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
  "ф": "f", "х": "h", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "sch",
  "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
};

/** Русская → латиница (ники каналов); латиница и цифры проходят как есть. */
export function translit(s: string): string {
  return s.split("").map((c) => RU_LAT[c] ?? c).join("");
}

// QWERTY → ЙЦУКЕН: вторая попытка разбора, когда фразу набрали не в той раскладке
const LAYOUT_MAP: Record<string, string> = {
  q: "й", w: "ц", e: "у", r: "к", t: "е", y: "н", u: "г", i: "ш", o: "щ", p: "з",
  a: "ф", s: "ы", d: "в", f: "а", g: "п", h: "р", j: "о", k: "л", l: "д",
  z: "я", x: "ч", c: "с", v: "м", b: "и", n: "т", m: "ь",
  "[": "х", "]": "ъ", ";": "ж", "'": "э", ",": "б", ".": "ю", "`": "ё",
};

/** «gjujlf yf pfdnhf» → «погода на завтра». Пустая строка, если править нечего. */
export function fixLayout(text: string): string {
  const t = text.trim().toLowerCase();
  if (!t || /[а-яё]/.test(t) || !/^[a-z[\];'`,.\- ]+$/.test(t)) return "";
  return t.split("").map((ch) => LAYOUT_MAP[ch] ?? ch).join("");
}

// ── Каналы на видеоплатформах ──
// Константы вынесены из parse(): раньше пересоздавались на каждую фразу
// (при fixLayout — дважды).
// «открой на твиче арвен 93», «арвен93 на ютубе», «на вк видео арвен93».
// Пробелы в нике убираем, кириллицу транслитерируем — каналы набирают латиницей.
// «включи музыку на ютубе» — это НЕ канал «включимузыку», а поиск по сайту:
// фразы с глаголом-командой или словом контента (музыка, фильм…) уходим искать.
const IMP_WORDS =
  "включи|включить|открой|открыть|запусти|запустить|поставь|поставить|вруби|выведи|покажи|найди|найти|поищи|сделай|дай|сыграй|играй|играем|прочитай|хочу|послушай|послушать|транслируй";
const IMP_TEST = new RegExp(`(?:^|\\s)(?:${IMP_WORDS})(?=\\s|$)`);
const IMP_STRIP = new RegExp(`(?:^|\\s)(?:${IMP_WORDS})(?=\\s|$)`, "g");
const MEDIA_WORDS = /(музык|песн|клип|видео|фильм|ролик|стрим|подкаст|плейлист|радио|что-нибудь|чтонибудь)/;
const CHANNEL_SITES: {
  tail: RegExp; head: RegExp; url: (ch: string) => string; search: (q: string) => string;
  label: string; squeeze: boolean; defaultQuery: string;
  /** true — вместо страницы поиска сразу играть первый ролик (ytPlay). */
  play?: boolean;
}[] = [
  {
    tail: /на\s+(?:твич[е]?|twitch)\s+([a-zа-яё0-9]+(?:\s+[a-zа-яё0-9]+){0,2})$/,
    head: /^(.+?)\s+на\s+(?:твич[е]?|twitch)$/,
    url: (ch) => `https://www.twitch.tv/${ch}`,
    search: (q) => `https://www.twitch.tv/search?term=${encodeURIComponent(q)}`,
    label: "Twitch", squeeze: true, defaultQuery: "музыка",
    play: true,
  },
  {
    tail: /на\s+(?:ютуб[е]|ютюб[е]?|youtube)\s+([@a-zа-яё0-9]+(?:\s+[@a-zа-яё0-9]+){0,2})$/,
    head: /^(.+?)\s+на\s+(?:ютуб[е]|ютюб[е]?|youtube)$/,
    url: (ch) => `https://www.youtube.com/@${ch}`,
    search: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
    label: "YouTube", squeeze: true, defaultQuery: "музыка",
    play: true,
  },
  {
    // у VK Видео нет коротких ников — всегда поиск по названию
    tail: /на\s+(?:вк\s*видео|вквидео)\s+([a-zа-яё0-9]+(?:\s+[a-zа-яё0-9]+){0,2})$/,
    head: /^(.+?)\s+на\s+(?:вк\s*видео|вквидео)$/,
    url: (ch) => `https://vkvideo.ru/search?q=${encodeURIComponent(ch)}`,
    search: (q) => `https://vkvideo.ru/search?q=${encodeURIComponent(q)}`,
    label: "VK Видео", squeeze: false, defaultQuery: "музыка",
  },
];

/** «закрой вкладку/стрим/канал/видео [имя] на твиче/ютубе» → интент закрытия
 *  вкладок сайта (НЕ поиск канала — раньше «закрой канал самойлов на твиче»
 *  уходило в GQL-поиск и отвечало «канала не нашёл»). Сайты: Twitch, YouTube.
 *  Разбирает вариации: «закрой твич», «закрой вкладку твич/twitch»,
 *  «закрой все вкладки твича/ютуба», «закрой канал самойлов на твиче»,
 *  «закрой видео X на ютубе», «закрой на твиче самойлов». channel — имя
 *  канала транслитом (логины латиницей, «_» голосом не передать), raw —
 *  как сказано (для заголовков вкладок на кириллице), all — «все/обе».
 *  Возвращает null, если фраза не про закрытие. */
export function parseSiteClose(text: string): Intent | null {
  const t = text.replace(/ё/g, "е").trim();
  if (!/^закр[а-яё]*(\s|$)/.test(t)) return null; // закрой/закройте/закрывай
  const isTwitch = /(?:твич|twitch)/.test(t);
  const isYouTube = /(?:ютуб|ютюб|youtube)/.test(t);
  if (isTwitch === isYouTube) return null; // сайт не назван или названы оба
  const site = isTwitch ? "Twitch" : "YouTube";
  let rest = t.replace(/^закр[а-яё]*\s+/, "");
  const all = /^(?:все|обе|обеих)\s+/.test(rest);
  if (all) rest = rest.replace(/^(?:все|обе|обеих)\s+/, "");
  rest = rest
    .replace(/вкладк[а-яё]*/g, " ")
    .replace(/трансляци[а-яё]*/g, " ")
    .replace(/стрим[а-яё]*/g, " ")
    .replace(/канал[а-яё]*/g, " ")
    .replace(/видео/g, " ")
    .replace(/ролик[а-яё]*/g, " ")
    .replace(/(?:на\s+)?твич[а-яё]*/g, " ")
    .replace(/(?:на\s+)?ютуб[а-яё]*/g, " ")
    .replace(/(?:на\s+)?ютюб[а-яё]*/g, " ")
    .replace(/twitch/g, " ")
    .replace(/youtube/g, " ")
    .replace(/(?:^|\s)(?:с|со)\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // подчёркивания голосом не передать — вырезаем, как в поиске каналов
  const clean = rest
    .replace(/нижн[еия][а-яё]*\s+подчерк[а-яё]*/gi, " ")
    .replace(/(?<![а-яё])подчерк[а-яё]*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const channel = clean ? translit(clean) : "";
  return {
    kind: "siteClose",
    params: {
      site,
      ...(channel ? { channel } : {}),
      ...(clean && clean !== channel ? { raw: clean } : {}),
      ...(all ? { all: true } : {}),
    },
    reply: "",
  };
}

export function parse(raw: string): Intent | null {
  const text = raw.trim().toLowerCase().replace(/[!.,?]+$/, "");

  if (/^(привет|здравствуй|здарова|хай|добр(ый|ое)\s(утро|день|вечер))/.test(text)) {
    return { kind: "greet", params: {}, reply: L("Слушаю вас. Чем могу быть полезен?", "I'm listening. How can I help?") };
  }
  // ── Английские команды ядра (этап 33) — рядовой блок после приветствия ──
  if (/^(hi|hello|hey)( there|,? artus|,? jarvis)?$/.test(text)) {
    return { kind: "greet", params: {}, reply: L("Слушаю вас. Чем могу быть полезен?", "I'm listening. How can I help?") };
  }
  if (/^(what time is it|current time)$/.test(text)) {
    return { kind: "time", params: {}, reply: "" };
  }
  if (/^(what'?s (the )?date( today)?|what day is (it|today))$/.test(text)) {
    return { kind: "date", params: {}, reply: "" };
  }
  {
    const m = text.match(/^what'?s the weather( like)?( in (.+))?$/) ?? text.match(/^weather( in (.+))?$/);
    if (m) {
      return { kind: "weather", params: { city: (m[3] ?? m[5] ?? "").replace(/^in\s+/, ""), tomorrow: false }, reply: "" };
    }
  }
  if (/^volume up$|^turn (it|the volume) up$/.test(text)) {
    return { kind: "volumeDelta", params: { delta: 10 }, reply: "" };
  }
  if (/^volume down$|^turn (it|the volume) down$/.test(text)) {
    return { kind: "volumeDelta", params: { delta: -10 }, reply: "" };
  }
  if (/^mute$/.test(text)) {
    return { kind: "volume", params: { action: "mute" }, reply: "" };
  }
  if (/^(take a )?screenshot$/.test(text)) {
    return { kind: "screenshot", params: {}, reply: L("Снимаю экран", "Taking a screenshot") };
  }
  if (/^shut down (the )?(computer|pc|system)$|^power off$/.test(text)) {
    return { kind: "power", params: { action: "shutdown" }, confirm: L("Выключить компьютер через 10 секунд?", "Shut down the computer in 10 seconds?"), reply: "" };
  }
  if (/^(restart|reboot)( the)? (computer|pc|system)$/.test(text)) {
    return { kind: "power", params: { action: "restart" }, confirm: L("Перезагрузить компьютер через 10 секунд?", "Restart the computer in 10 seconds?"), reply: "" };
  }
  if (/^(go to sleep|put the (computer|pc) to sleep)$/.test(text)) {
    return { kind: "power", params: { action: "sleep" }, confirm: L("Усыпить компьютер?", "Put the computer to sleep?"), reply: "" };
  }
  if (/^lock (the )?(computer|pc|screen)$/.test(text)) {
    return { kind: "power", params: { action: "lock" }, reply: L("Блокирую экран", "Locking the screen") };
  }
  if (/^cancel (the )?shutdown$|^abort (the )?shutdown$/.test(text)) {
    return { kind: "power", params: { action: "abort" }, reply: L("Отменяю выключение", "Cancelling the shutdown") };
  }
  if (/^system (status|info( rmation)?)$/.test(text)) {
    return { kind: "sysinfo", params: {}, reply: L("Проверяю систему", "Checking the system") };
  }
  if (/^(list|show) (the )?processes$/.test(text)) {
    return { kind: "processes", params: {}, reply: "" };
  }
  if (/^read (the )?clipboard$/.test(text)) {
    return { kind: "clipboardRead", params: {}, reply: L("Читаю буфер обмена", "Reading the clipboard") };
  }
  if (/^open (the )?settings$|^settings$/.test(text)) {
    return { kind: "openSettings", params: {}, reply: L("Открываю настройки", "Opening settings") };
  }
  if (/^show (the )?chat$|^open (the )?chat$/.test(text)) {
    return { kind: "showChat", params: {}, reply: L("Открываю чат", "Opening the chat") };
  }
  if (/^hide (the )?chat$|^close (the )?chat$/.test(text)) {
    return { kind: "hideChat", params: {}, reply: "" };
  }
  if (/^(what can you do|open the help|show the help|help window)$/.test(text)) {
    return { kind: "openHelp", params: {}, reply: L("Открываю справку", "Opening the help") };
  }
  // свой интерфейс: чат и настройки
  if (/^(покажи|открой|верни)\s+(свой\s+)?чат$/.test(text)) {
    return { kind: "showChat", params: {}, reply: L("Открываю чат", "Opening the chat") };
  }
  if (/^(скрой|спрячь|закрой|убери)\s+(свой\s+)?чат$/.test(text)) {
    return { kind: "hideChat", params: {}, reply: "" };
  }
  if (/^(откро[йю]\s+(свои|твои)\s+настройк[а-яё]*|откро[йю]\s+настройк[а-яё]*|настройки)$/.test(text)) {
    return { kind: "openSettings", params: {}, reply: L("Открываю настройки", "Opening settings") };
  }
  // «справка» — отдельное окно с полным списком возможностей
  if (/^(справка|помощь в окне|открой (справку|помощь|окно справки)|покажи справку|что ты умеешь подробно)$/.test(text)) {
    return { kind: "openHelp", params: {}, reply: L("Открываю справку", "Opening the help") };
  }
  if (/^(закрой|сверни|убери)\s+(справку|помощь|окно справки)$/.test(text)) {
    return { kind: "closeHelp", params: {}, reply: "" };
  }
  // оверлей: пропускать ли клики сквозь окно (перетаскивание при этом выключено)
  if (/^(пропускай|пропусти)\s+(клики|мышь|нажатия)|^не мешай$/.test(text)) {
    return { kind: "overlayPass", params: { pass: true }, reply: "" };
  }
  if (/^верни\s+(управление|окно)|^(не пропускай|перестань пропускать)\s+(клики|мышь|нажатия)?$/.test(text)) {
    return { kind: "overlayPass", params: { pass: false }, reply: "" };
  }
  if (/что ты умеешь|помощь|help|список команд|доступные команды/.test(text)) {
    return { kind: "help", params: {}, reply: "" };
  }
  if (/^(который час|сколько времени)$|^время$/.test(text)) {
    return { kind: "time", params: {}, reply: "" };
  }
  if (/какое\s(сегодня\s)?число|какая\s(сегодня\s)?дата|день недели/.test(text)) {
    return { kind: "date", params: {}, reply: "" };
  }

  // ── Телефон (проверяем ДО общего «открой») ──
  if (/статус телефона|состояние телефона|заряд телефона|батарея телефона|телефон на связи/.test(text)) {
    return { kind: "phoneStatus", params: {}, reply: L("Проверяю телефон", "Checking the phone") };
  }
  let m = text.match(/позвони\s+(?:на\s+)?([+\d][\d\s()\-]{5,})/);
  if (m) {
    const number = m[1].replace(/[^+\d]/g, "");
    return {
      kind: "phoneCall", params: { number },
      confirm: L(`Набрать номер ${number} на телефоне?`, `Dial ${number} on the phone?`),
      reply: L(`Готовлю вызов ${number}`, `Dialling ${number}`),
    };
  }
  m = text.match(/(?:напиши|отправь)\s+(?:смс|sms|сообщение)?\s*(?:на\s+)?([+\d][\d\s()\-]{5,})\s+(?:с\sтекстом\s+)?(.+)/);
  if (m) {
    const number = m[1].replace(/[^+\d]/g, "");
    return {
      kind: "phoneSms", params: { number, text: m[2] },
      reply: L(`Открываю черновик SMS для ${number}`, `Opening an SMS draft for ${number}`),
    };
  }
  m = text.match(/открой\s+(.+?)\s+на телефоне/);
  if (m) {
    return { kind: "phoneOpenApp", params: { package: m[1].replace(/\s+/g, "") }, reply: L(`Ищу ${m[1]} на телефоне`, `Looking for ${m[1]} on the phone`) };
  }
  if (/включи экран телефона|разбуди телефон|разбуди экран/.test(text)) {
    return { kind: "phoneScreen", params: { on: true }, reply: L("Бужу экран телефона", "Waking the phone screen") };
  }
  if (/выключи экран телефона|погаси экран телефона|заблокируй телефон/.test(text)) {
    return { kind: "phoneScreen", params: { on: false }, reply: L("Гашу экран телефона", "Turning off the phone screen") };
  }
  if (/скрин[а-яё]*\s(с|на)\sтелефон|покажи экран телефона|что на экране телефона/.test(text)) {
    return { kind: "phoneShot", params: {}, reply: L("Снимаю экран телефона", "Capturing the phone screen") };
  }
  m = text.match(/(?:список|списке)\sприложений(?:\sна телефоне)?(?:\s+:(.+))?/);
  if (m) {
    return { kind: "phonePkgs", params: { filter: (m[1] ?? "").trim() }, reply: L("Получаю список приложений", "Getting the app list") };
  }

  if (/^(завтра|сегодня|вчера|послезавтра)$/.test(text)) {
    const offset = text === "завтра" ? 1 : text === "послезавтра" ? 2 : text === "вчера" ? -1 : 0;
    return { kind: "date", params: { offset }, reply: "" };
  }

  // ── Программы (индекс меню Пуск) ──
  if (/^(список программ|какие программы|установленные программы|какие есть программы)/.test(text)) {
    return { kind: "listApps", params: {}, reply: L("Читаю индекс программ", "Reading the program index") };
  }
  if (/(обнови|пересканируй|перезагрузи|проверь)\s+(список\s+)?программ/.test(text)) {
    return { kind: "rescanApps", params: {}, reply: L("Пересканирую программы", "Rescanning programs") };
  }
  if (/^(а?\s*(следующие|дальше|ещё|еще)|продолжи(ть)?|следующая страница)$/.test(text)) {
    return { kind: "nextApps", params: {}, reply: "" };
  }

  // ── Журнал ──
  if (/^(очисти(ть)? (лог|журнал)|сотри (лог|журнал))/.test(text)) {
    return { kind: "clearLog", params: {}, reply: "" };
  }

  // ── ПК: приложения и веб ──
  for (const site of CHANNEL_SITES) {
    const m = text.match(site.tail) ?? text.match(site.head);
    if (!m) continue;
    const name = m[1].trim();
    // \b с кириллицей не работает, мусорные имена отсеиваем после матча:
    // «что на твиче» — вопрос; «включи музыку на ютубе» — команда, не канал
    if (/^(что|кто|как|где|когда|почему|какой|какая)(\s|$)/.test(name)) continue;
    // «закрой канал/стрим/видео <имя> на твиче/ютубе» — закрытие вкладки,
    // а не поиск канала: проверяем ДО ветки медиа-слов, иначе «стрим»/«видео»
    // уводят в ytPlay
    if (site.label === "Twitch" || site.label === "YouTube") {
      const close = parseSiteClose(text);
      if (close) return close;
    }
    if (IMP_TEST.test(name) || MEDIA_WORDS.test(name)) {
      // поиск по платформе: убираем глаголы-команды, оставляем контент
      let query = name.replace(IMP_STRIP, " ").replace(/\s+/g, " ").trim();
      // «что-нибудь» и голое «видео» в поиск не годятся — берём запрос по умолчанию
      if (/^(что-?нибудь|видео)$/i.test(query)) query = site.defaultQuery;
      query = query || site.defaultQuery;
      // YouTube и Twitch — сразу играем первый результат (модуль ytplay);
      // VK Видео без логина поиск не отдаёт — там страница результатов
      if (site.play) {
        return {
          kind: "ytPlay",
          params: { query, site: site.label, fallback: site.search(query) },
          reply: L(`Включаю «${query}» на ${site.label}`, `Playing «${query}» on ${site.label}`),
        };
      }
      return {
        kind: "openUrl",
        params: { url: site.search(query) },
        reply: L(`Ищу «${query}» на ${site.label}`, `Searching «${query}» on ${site.label}`),
      };
    }
    // Twitch — особый случай: число «нижних подчёркиваний» голосом не
    // передать (STT пишет сколько угодно), а каналы различаются ими
    // («samoylov», «samoylov_», «samoylov___»). Служебные слова вырезаем,
    // логин транслитерируем, а точный канал находит twitch_play
    // (сопоставление логинов без учёта «_» в yt.rs).
    if (site.label === "Twitch") {
      if (/^(открой|запусти|включи|покажи|зайди)$/i.test(name)) return null; // канал не назван
      const q = translit(
        name
          .replace(/нижн[еия][а-яё]*\s+подчерк[а-яё]*/gi, " ")
          .replace(/(?<![а-яё])подчерк[а-яё]*/gi, " ")
          .replace(/\s+/g, " ")
          .trim(),
      );
      if (!q) return null;
      return {
        kind: "twitchPick",
        params: { query: q },
        reply: L(`Ищу канал «${q}» на Twitch`, `Looking for the channel «${q}» on Twitch`),
      };
    }
    if (site.label === "YouTube") {
      // «открой канал шумора на ютубе»: слово «канал» — не часть имени
      // (кейс 2026-11-10: «каналшумора» склеивалось в @kanalshumora)
      const chan = name.replace(/^канал[а-яё]*\s+/i, "").replace(/^@/, "").trim();
      if (!chan) return null;
      // латиница → похоже на @handle, открываем напрямую; кириллица →
      // хэндл латиницей не угадать, открываем поиск по каналам YouTube
      if (/^[a-z0-9._-]+$/i.test(chan)) {
        return {
          kind: "openUrl",
          params: { url: `https://www.youtube.com/@${chan}` },
          reply: L(`Открываю YouTube-канал: ${chan}`, `Opening YouTube channel: ${chan}`),
        };
      }
      // sp=EgIQAg%3D%3D — фильтр «Каналы» в поиске YouTube
      return {
        kind: "openUrl",
        params: { url: `https://www.youtube.com/results?search_query=${encodeURIComponent(chan)}&sp=EgIQAg%3D%3D` },
        reply: L(`Ищу канал «${chan}» на YouTube`, `Looking for the channel «${chan}» on YouTube`),
      };
    }
    const ch = site.squeeze ? translit(name.replace(/\s+/g, "")) : translit(name);
    return {
      kind: "openUrl",
      params: { url: site.url(ch) },
      reply: L(`Открываю ${site.label}: ${ch}`, `Opening ${site.label}: ${ch}`),
    };
  }
  // одно слово из словаря сайтов: «открой ютуб», «включи твич», «вк»
  m = text.match(/^(?:открой|запусти|включи)?\s*([a-zа-яё]+)$/);
  if (m && KNOWN_SITES[m[1]]) {
    return { kind: "openUrl", params: { url: KNOWN_SITES[m[1]] }, reply: L(`Открываю ${m[1]}`, `Opening ${m[1]}`) };
  }
  // «открой сайт твич», «а в той сайт твич» — про интернет, а не про программы;
  // иначе «сайт» заматчится в ярлык вроде «Сайт NTLite в Интернете»
  m = text.match(/сайт\s+([а-яёa-z0-9-]+(?:\s+[а-яёa-z0-9-]+){0,2})$/);
  if (m) {
    const tail = m[1].trim();
    const site = KNOWN_SITES[tail] ? tail : tail.split(" ").pop() ?? tail;
    const url = KNOWN_SITES[site];
    if (url) return { kind: "openUrl", params: { url }, reply: L(`Открываю ${site}`, `Opening ${site}`) };
    return { kind: "search", params: { query: tail }, reply: L(`Ищу сайт: ${tail}`, `Searching for the site: ${tail}`) };
  }
  m = text.match(/^(?:открой|запусти|включи)\s+(.+)$/);
  if (m) {
    const target = m[1].trim();
    if (isUrl(target)) {
      const url = /^https?:/i.test(target) ? target : `https://${target}`;
      return { kind: "openUrl", params: { url }, reply: L(`Открываю ${target}`, `Opening ${target}`) };
    }
    return { kind: "openApp", params: { name: target }, reply: L(`Открываю ${target}`, `Opening ${target}`) };
  }
  m = text.match(/^(?:найди|поищи|погугли|поиск)\s+(?:в интернете\s+)?(.+)$/);
  if (m) return { kind: "search", params: { query: m[1] }, reply: L(`Ищу: ${m[1]}`, `Searching: ${m[1]}`) };
  // «открой погоду» — явно к сайту; простая «погода …» — голосом
  if (/^открой\s+погод/.test(text)) {
    return { kind: "weather", params: { open: true, city: "" }, reply: L("Открываю погоду в браузере", "Opening the weather in the browser") };
  }
  if (/^погода/.test(text) || /прогноз погоды/.test(text) || /^какая погода/.test(text)) {
    // \b не работает с кириллицей — ищем «завтра» через lookbehind,
    // чтобы не задеть «послезавтра»
    const tomorrow = /(?<!после)завтра/.test(text);
    const city = text
      .replace(/^какая погода/, "")
      .replace(/^прогноз погоды/, "")
      .replace(/^погода/, "")
      .replace(/^(?:\s+(?:в|во|для|на))?\s*/, "")
      // «завтра» и иже с ними могут стоять в любом месте фразы
      .replace(/(послезавтра|завтра|сегодня|сейчас)/g, "")
      .replace(/[?!.]+$/, "")
      .trim();
    return { kind: "weather", params: { city, tomorrow }, reply: city ? L(`Смотрю погоду: ${city}`, `Checking the weather: ${city}`) : L("Смотрю погоду", "Checking the weather") };
  }

  // ── Звук, яркость, экран ──
  // Порядок важен: сперва фразы С ЧИСЛОМ, потом общие «тише/громче».
  // Раньше число игнорировалось: «тише на 10» давало ОДНО нажатие
  // медиа-клавиши (~2% в Windows).
  // 1) «сделай звук на 50», «громкость на 40» — точное значение
  m = text.match(/(?:звук|громкость)\s+(?:на\s+)?([^.,!?]+)/i);
  if (m) {
    const raw = m[1].replace(/процент[а-яё]*/gi, "").trim();
    const n = parseNumber(raw);
    if (n !== null && n >= 0 && n <= 100) {
      return { kind: "volumeSet", params: { level: n }, reply: L(`Ставлю громкость ${n}%`, `Setting volume to ${n}%`) };
    }
  }
  // 2) «тише на 10», «громче на двадцать», «громкость вниз на 15» — дельта
  const volDelta = text.match(/(погромче|громче|потише|тише|громкость (?:вниз|ниже|меньше|вверх|выше|больше))\s+на\s+([^.,!?]+)/i);
  if (volDelta) {
    const raw = volDelta[2].replace(/процент[а-яё]*/gi, "").trim();
    const n = parseNumber(raw);
    if (n !== null && n > 0) {
      const up = /(громче|погромче|вверх|выше|больше)/i.test(volDelta[1]);
      const delta = up ? Math.min(n, 100) : -Math.min(n, 100);
      const sign = delta > 0 ? "+" : "";
      return { kind: "volumeDelta", params: { delta }, reply: L(`Громкость ${sign}${delta}%`, `Volume ${sign}${delta}%`) };
    }
  }
  // 3) EN: «volume 50», «set volume to 40»
  m = text.match(/volume\s+(?:to\s+)?(\d{1,3})\b/i);
  if (m) {
    const n = Math.min(100, Math.max(0, parseInt(m[1], 10)));
    return { kind: "volumeSet", params: { level: n }, reply: L(`Ставлю громкость ${n}%`, `Setting volume to ${n}%`) };
  }
  // 4) без числа: «тише»/«громче» — честный шаг ±10% через точный volume_delta
  //    (раньше — одно нажатие медиа-клавиши ≈ 2%)
  if (/погромче|громче|громкость (вверх|выше|больше)/.test(text)) {
    return { kind: "volumeDelta", params: { delta: 10 }, reply: L("Делаю громче", "Turning the volume up") };
  }
  if (/потише|тише|громкость (вниз|ниже|меньше)/.test(text)) {
    return { kind: "volumeDelta", params: { delta: -10 }, reply: L("Делаю тише", "Turning the volume down") };
  }
  // «выключи звук твича» — это вкладка браузера (browser.ts, tabMute), а не свой звук
  if ((/выключи звук|без звука|убери звук|мьют/.test(text) || /^включи звук$/.test(text))
      && !/(твич|twitch|ютуб|youtube|вкладк)/.test(text)) {
    return { kind: "volume", params: { action: "mute" }, reply: L("Переключаю звук", "Toggling the sound") };
  }
  m = text.match(/яркость\s+(?:на\s+)?(\d+)/);
  if (m) return { kind: "brightness", params: { level: parseInt(m[1], 10) }, reply: L(`Ставлю яркость ${m[1]}%`, `Setting the brightness to ${m[1]}%`) };
  if (/(сделай\s)?(скриншот|скрин|снимок) экрана|^скриншот$|^скрин$/.test(text)) {
    return { kind: "screenshot", params: {}, reply: L("Делаю скриншот", "Taking a screenshot") };
  }

  // ── Медиа: пауза и перемотка (клавиши получит плеер в фокусе) ──
  // «продолжай» проверяем раньше: «убери паузу» тоже содержит слово «пауза»
  if (/снять с паузы|убери паузу|продолжай|возобнови|продолж(ить|ай) (видео|фильм|стрим|просмотр)/.test(text) || /^(плей|играть|играем)$/.test(text)) {
    return { kind: "media", params: { action: "resume" }, reply: L("Продолжаю", "Resuming") };
  }
  if (/пауз|останови (видео|фильм|стрим|просмотр)/.test(text)) {
    return { kind: "media", params: { action: "pause" }, reply: L("Пауза", "Pausing") };
  }
  m = text.match(/(?:^|\s)((?:про|пере|от)?мо(?:та|к)|(?:про|пере|от)?матыв)[а-яё]*\s+(.+)$/);
  if (m) {
    // разбор по токенам, а не позициям: направление и единицы могут стоять
    // где угодно — «на 2 минуты вперед», «вперед на 120 секунд», «видео на
    // две минуты назад». Плюс STT-варианты: «промокай» (т↔к), «проматывай».
    const tail = m[2];
    const back = /(?:^|\s)(назад|обратно)(?:\s|$)/.test(tail);
    const tm = tail.match(/(\d+|[а-яё]+)\s*(секунд\w*|сек|минут[а-яё]*|час[а-яё]+|часов?)/);
    let secs = 10; // без времени — дефолт 10 секунд
    if (tm) {
      const n = parseNumber(tm[1].trim()) ?? 10;
      const unit = tm[2].toLowerCase();
      secs = unit.startsWith("сек") ? n : unit.startsWith("мин") ? n * 60 : n * 3600;
    }
    // одна стрелка ≈ 5 секунд у YouTube и Twitch; максимум 240 нажатий = 20 минут
    const count = Math.max(1, Math.min(240, Math.round(secs / 5)));
    return {
      kind: "media",
      params: { action: back ? "back" : "forward", count },
      reply: L(`Мотаю ${back ? "назад" : "вперёд"} на ${count * 5} секунд`, `Seeking ${back ? "back" : "forward"} ${count * 5} seconds`),
    };
  }

  // ── Процессы и питание ──
  if (/процессы|что грузит|список процессов|самые тяжёлые/.test(text)) {
    return { kind: "processes", params: {}, reply: L("Смотрю процессы", "Checking the processes") };
  }
  m = text.match(/(?:убей|заверши|сними задачу)\s+(?:процесс\s+)?(.+)/);
  if (m) {
    return {
      kind: "kill", params: { target: m[1].trim() },
      confirm: L(`Принудительно завершить процесс «${m[1].trim()}»?`, `Kill process «${m[1].trim()}»?`),
      reply: "",
    };
  }
  // «выключи АРТУС» — закрыть ассистента, а не ПК; раньше «выключи компьютер».
  // Голое «выход/выходи» — тоже сюда: без этого уходило в LLM и «думало» ~12 с
  // (холодный старт модели, кейс 15.11.2026)
  if (/выключи (артус|артёма)|выключись|^(выход|выходи)$|закрой(те)? (артус|артёма|приложение|себя)|заверши работу/.test(text)) {
    return { kind: "exit", params: {}, reply: L("До свидания. Все фоновые процессы выгружу.", "Goodbye. I'll unload all the background processes.") };
  }
  if (/выключи (компьютер|комп|пк|виндовс)/.test(text)) {
    return {
      kind: "power", params: { action: "shutdown" },
      confirm: L("Выключить компьютер через 10 секунд?", "Shut down the computer in 10 seconds?"),
      reply: "",
    };
  }
  if (/перезагруз/.test(text)) {
    return {
      kind: "power", params: { action: "restart" },
      confirm: L("Перезагрузить компьютер через 10 секунд?", "Restart the computer in 10 seconds?"),
      reply: "",
    };
  }
  if (/спящий режим|усни|усыпи (компьютер|комп|пк)/.test(text)) {
    return {
      kind: "power", params: { action: "sleep" },
      confirm: L("Усыпить компьютер?", "Put the computer to sleep?"),
      reply: "",
    };
  }
  if (/заблокируй (компьютер|комп|пк|экран)|заблокируй$/.test(text)) {
    return { kind: "power", params: { action: "lock" }, reply: L("Блокирую экран", "Locking the screen") };
  }
  if (/отмени выключение|отмени перезагрузку/.test(text)) {
    return { kind: "power", params: { action: "abort" }, reply: L("Отменяю выключение", "Cancelling the shutdown") };
  }
  if (/статус системы|состояние (системы|компьютера)|инфо(рмация)? о системе|как себя чувствует/.test(text)) {
    return { kind: "sysinfo", params: {}, reply: L("Проверяю систему", "Checking the system") };
  }

  // ── Напоминания и заметки ──
  m = text.match(/^напомни(?:\s+мне)?\s+в\s+(\d{1,2})[:.](\d{2})\s*(.*)$/);
  if (m) {
    const now = new Date();
    let at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parseInt(m[1], 10), parseInt(m[2], 10));
    if (at.getTime() <= now.getTime()) at = new Date(at.getTime() + 86_400_000);
    return { kind: "reminder", params: { at: at.getTime(), text: m[3] || L("Напоминание", "Reminder") }, reply: "" };
  }
  m = text.match(/^напомни(?:\s+мне)?\s+через\s+(.+)$/);
  if (m) {
    const rest = m[1];
    const delay = parseDuration(rest);
    if (delay !== null) {
      const noteText = rest.replace(/^(\d+|[а-яё ]+?)\s*(секунд[а-яё]*|минут[а-яё]*|час[а-яё]*)\s*/i, "").trim();
      return {
        kind: "reminder",
        params: { at: Date.now() + delay, text: noteText || L("Напоминание", "Reminder") },
        reply: "",
      };
    }
  }
  // «сделай напоминание выключить курицу через 10 минут», «через 10 минут
  // сделай напоминание выключить курицу» — время может стоять до или после
  // текста напоминания (кейс 2026-11-10: уходило в отложенный shutdown)
  if (/напоминани/i.test(text)) {
    // «через полчаса» отдельно: «пол» иначе глотается как число перед «часа»
    const hm = text.match(/через\s+полчаса/i);
    const dm = hm ? null : text.match(/через\s+(\d+|[а-яё]+(?:\s+[а-яё]+)?)?\s*(секунд[а-яё]*|минут[а-яё]*|час[а-яё]*)/i);
    const stamp = hm ? hm[0] : dm?.[0];
    const delay = hm ? 30 * 60_000 : dm ? parseDuration(`${dm[1] ?? "1"} ${dm[2]}`) : null;
    if (stamp && delay !== null) {
      const noteText = text
        .replace(stamp, " ")
        .replace(/(?:сделай|поставь|добавь|установи)\s+/gi, " ")
        .replace(/напоминание/gi, " ")
        .replace(/\s+/g, " ")
        .replace(/^(?:мне\s+|что\s+|о\s+)+/i, "")
        .trim();
      return {
        kind: "reminder",
        params: { at: Date.now() + delay, text: noteText || L("Напоминание", "Reminder") },
        reply: "",
      };
    }
  }
  // «set a reminder to turn off the stove in 10 minutes», «remind me to call
  // mom in 20 minutes» — время в конце, глагол в начале (en)
  if (/reminder|remind me/i.test(text)) {
    const dm = text.match(/in\s+(\d+)\s*(seconds?|minutes?|hours?)/i);
    if (dm) {
      const n = parseInt(dm[1], 10);
      const unit = dm[2].toLowerCase();
      const delay = unit.startsWith("sec") ? n * 1000 : unit.startsWith("min") ? n * 60_000 : n * 3_600_000;
      const noteText = text
        .replace(dm[0], " ")
        .replace(/^\s*(?:please\s+|can you\s+)?(?:set|create|make)\s+(?:a\s+|an\s+)?reminder\s+(?:to\s+|that\s+|about\s+)?/i, "")
        .replace(/^\s*remind\s+me\s+(?:to\s+|about\s+)?/i, "")
        .replace(/\s+/g, " ")
        .trim();
      return {
        kind: "reminder",
        params: { at: Date.now() + delay, text: noteText || L("Напоминание", "Reminder") },
        reply: "",
      };
    }
  }
  m = text.match(/^таймер(?:\s+на)?\s+(.+)$/);
  if (m) {
    const delay = parseDuration(m[1]);
    if (delay !== null) {
      return { kind: "reminder", params: { at: Date.now() + delay, text: L("⏰ Время вышло!", "⏰ Time's up!") }, reply: "" };
    }
  }
  m = text.match(/^(?:заметка|запиши)\s+(.+)$/);
  if (m) return { kind: "note", params: { text: m[1] }, reply: "" };
  if (/мои заметки|покажи заметки|что (я )?записывал/.test(text)) {
    return { kind: "notes", params: {}, reply: L("Читаю заметки", "Reading the notes") };
  }

  // ── Файлы ──
  m = text.match(/^найди\s+файл[а-яё]*\s+(.+?)(?:\s+в\s+(.+))?$/);
  if (m) return { kind: "findFile", params: { name: m[1], dir: m[2] ?? "" }, reply: L(`Ищу файлы «${m[1]}»`, `Searching for files «${m[1]}»`) };
  m = text.match(/^удали\s+(?:файл|папку)\s+(.+)$/);
  if (m) {
    return {
      kind: "delete", params: { path: m[1].trim() },
      confirm: L(`Удалить «${m[1].trim()}» безвозвратно?`, `Delete «${m[1].trim()}» permanently?`),
      reply: "",
    };
  }
  m = text.match(/^открой\s+(?:папку|директорию|каталог)\s+(.+)$/);
  if (m) return { kind: "openPath", params: { path: m[1].trim() }, reply: L(`Открываю папку ${m[1]}`, `Opening the folder ${m[1]}`) };
  m = text.match(/^(?:покажи|что в|содержимое)\s+(?:папк\w+|каталог\w+|директор\w+)\s+(.+)$/);
  if (m) return { kind: "listDir", params: { path: m[1].trim() }, reply: L(`Смотрю в ${m[1]}`, `Looking into ${m[1]}`) };

  // ── Буфер обмена, лог ──
  m = text.match(/^(?:скопируй|в буфер)\s+(.+)$/);
  if (m) return { kind: "clipboardWrite", params: { text: m[1] }, reply: L("Скопировал в буфер", "Copied to the clipboard") };
  if (/что в буфере|прочитай буфер|содержимое буфера/.test(text)) {
    return { kind: "clipboardRead", params: {}, reply: L("Читаю буфер", "Reading the clipboard") };
  }
  if (/^(отчёт|отчет|журнал|лог|история команд)$/.test(text)) {
    return { kind: "log", params: {}, reply: L("Показываю журнал команд", "Showing the command log") };
  }
  if (/очисти(ть)? чат|сотри чат/.test(text)) {
    return { kind: "clear", params: {}, reply: "" };
  }
  if (/забудь\s+(весь\s+)?(разговор|диалог|контекст)|забудь всё|очисти (контекст|память диалога)/.test(text)) {
    return { kind: "forget", params: {}, reply: L("Разговор забыл, начинаю с чистого листа.", "Conversation forgotten — starting with a clean slate.") };
  }

  // ── Оценка последнего ответа (память действий) ──
  if (/^(молодец|хорошо|спасибо|отлично|верно|правильно|то,? что нужно|супер)$/.test(text)) {
    return { kind: "like", params: {}, reply: "" };
  }
  if (/^(плохо|неправильно|неверно|не то|ошибся|не так)$/.test(text)) {
    return { kind: "dislike", params: {}, reply: "" };
  }

  return {
    kind: "unknown",
    params: {},
    reply: L("Не распознал команду. Скажите «что ты умеешь» — покажу список.", "I didn't recognize the command. Say «what can you do» and I'll show the list."),
  };
}
