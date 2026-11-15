/**
 * Умный режим (этап 4): всё, что не распознали регулярки brain.ts, уходит
 * в локальную модель Ollama. Модель выбирает инструмент из каталога
 * (действия = те же kind из brain.ts) или отвечает свободным текстом.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Intent, Kind } from "./brain";
import { CORE_ACTIONS } from "./brain";
import { loadSettings, type Settings } from "./settings";
import { getLang, L } from "./i18n";
import { skillActions, skillPromptBlocks, skillTools } from "./skills/registry";
import { withTimeout } from "./util";

export interface OllamaStatus {
  server_up: boolean;
  model_installed: boolean;
  models: string[];
}

interface LlmDecision {
  action: string;
  args: Record<string, unknown>;
  text?: string;
  confirm?: boolean;
  actions?: { action: string; args?: Record<string, unknown>; confirm?: boolean }[];
}

// ── Каталог инструментов (действие = kind из brain.ts) ──
// dangerous: действие требует подтверждения — confirm подставляем сами,
// модели доверяем только выбор инструмента, не решение о безопасности.
interface Tool {
  sig: string;
  desc: string;
  dangerous?: boolean;
}

const TOOLS: Tool[] = [
  { sig: "openApp {name}", desc: "запустить программу по названию (name — как в меню «Пуск»)" },
  { sig: "openUrl {url}", desc: "открыть сайт" },
  { sig: "search {query}", desc: "поиск в интернете" },
  { sig: "weather {city?, tomorrow?}", desc: "погода; city можно опустить — берётся город по умолчанию" },
  { sig: "volume {action}", desc: "звук: action = up | down | mute" },
  { sig: "volumeSet {level}", desc: "установить громкость точно в N% (0–100)" },
  { sig: "volumeDelta {delta}", desc: "изменить громкость относительно текущей на N процентов (−100..100); «уменьши звук на 10%» → delta −10, «сделай потише на 15» → −15, «на 10% громче» → 10" },
  { sig: "brightness {level}", desc: "яркость экрана, 0–100" },
  { sig: "screenshot {}", desc: "скриншот экрана" },
  { sig: "media {action, count}", desc: "пауза/перемотка видео в плеере, который сейчас в фокусе: action = pause | resume | forward | back; count — сколько шагов по 5 секунд (только для forward/back)" },
  { sig: "processes {}", desc: "самые тяжёлые процессы" },
  { sig: "listApps {}", desc: "показать список установленных программ («какие программы установлены», «есть ли у меня игры»)" },
  { sig: "kill {target}", desc: "принудительно завершить процесс по имени", dangerous: true },
  { sig: "power {action}", desc: "action = shutdown | restart | sleep | lock | abort — питание КОМПЬЮТЕРА, не АРТУСА", dangerous: true },
  { sig: "exit {}", desc: "закрыть сам АРТУС («выключись», «выключи АРТУСА») — только когда просят закрыть ассистента, а не компьютер" },
  { sig: "sysinfo {}", desc: "состояние системы (CPU, память, батарея)" },
  { sig: "reminder {at, text}", desc: "напоминание; at — дата и время ISO 8601" },
  { sig: "note {text}", desc: "сохранить заметку НА ПАМЯТЬ («запиши, что…»); сочинить стих, письмо, текст — это chat: ты пишешь сам и отдаёшь в text" },
  { sig: "notes {}", desc: "показать заметки" },
  { sig: "findFile {name, dir?}", desc: "найти файл по имени (dir — где искать)" },
  { sig: "delete {path}", desc: "удалить файл или папку", dangerous: true },
  { sig: "openPath {path}", desc: "открыть папку" },
  { sig: "listDir {path}", desc: "показать содержимое папки" },
  { sig: "clipboardWrite {text}", desc: "скопировать текст в буфер" },
  { sig: "clipboardRead {}", desc: "прочитать буфер обмена" },
  { sig: "phoneStatus {}", desc: "статус телефона (подключение, батарея)" },
  { sig: "phoneCall {number}", desc: "позвонить по номеру", dangerous: true },
  { sig: "phoneSms {number, text}", desc: "подготовить SMS на номер" },
  { sig: "phoneOpenApp {package}", desc: "открыть приложение на телефоне по package" },
  { sig: "phoneScreen {on}", desc: "включить (true) или погасить (false) экран телефона" },
  { sig: "phoneShot {}", desc: "скриншот экрана телефона" },
  { sig: "showChat {}", desc: "показать чат АРТУСа (по умолчанию он скрыт — окно-оверлей)" },
  { sig: "hideChat {}", desc: "скрыть чат АРТУСа (вернуться в режим оверлея)" },
  { sig: "openSettings {}", desc: "открыть окно настроек АРТУСа («открой свои настройки»)" },
  { sig: "openHelp {}", desc: "открыть окно справки со списком всех возможностей АРТУСа («справка», «что ты умеешь подробно»)" },
  { sig: "closeHelp {}", desc: "закрыть окно справки («закрой справку»)" },
  { sig: "webAnswer {query}", desc: "быстрый ответ из интернета БЕЗ браузера: «найди, с каким счётом сыграл Спартак», результаты матчей, факты — поисковый запрос в query, ответ придёт голосом" },
  { sig: "currencyRate {base, target?}", desc: "курс валюты: base — код (USD, EUR, KZT…), target — код, в которой считать (не указан — валюта страны пользователя). Для «курс доллара», «сколько стоит евро»" },
  { sig: "chat {text}", desc: "обычный ответ без действия (вопросы, шутки, разговор)" },
];

const ACTIONS: ReadonlySet<string> = new Set(TOOLS.map((t) => t.sig.split(" ")[0]));

/** Полный каталог: ядро + инструменты модулей (skills). */
function allTools(): Tool[] {
  return [...TOOLS, ...skillTools().map((t) => ({ sig: t.sig, desc: t.desc, dangerous: t.dangerous }))];
}

/** Все имена действий, которые модель вправе выбрать. */
function allActions(): Set<string> {
  return new Set([...ACTIONS, ...CORE_ACTIONS, ...skillActions()]);
}

/**
 * JSON-схема для structured outputs: action зажат enum'ом каталога —
 * грамматика движка физически не даст модели выбрать чужое имя.
 * actions — массив шагов (этап 6): до 5 последовательных действий.
 */
function decisionSchema(): string {
  const actions = [...allActions()];
  const step = {
    type: "object",
    properties: {
      action: { type: "string", enum: actions },
      args: { type: "object" },
      confirm: { type: "boolean" },
    },
    required: ["action"],
  };
  return JSON.stringify({
    type: "object",
    properties: {
      // "chain" обязателен в enum: промт учит модель цепочкам, а structured
      // outputs без него физически не давали выдать action:"chain"
      action: { type: "string", enum: [...actions, "chat", "chain"] },
      args: { type: "object" },
      text: { type: "string" },
      confirm: { type: "boolean" },
      actions: { type: "array", maxItems: 5, items: step },
    },
    required: ["action"],
  });
}

async function systemPrompt(): Promise<string> {
  const now = new Date().toLocaleString("ru-RU", { dateStyle: "full", timeStyle: "short" });
  const tools = allTools().map((t) => `  ${t.sig} — ${t.desc}`).join("\n");
  const promptBlocks = await skillPromptBlocks();
  const en = getLang() === "en";
  const rules: string[] = en
    ? [
        "Use ONLY the tools from the list; never invent any.",
        "For questions, storytelling, jokes or small talk — action \"chat\" with a ready answer (answer in English, briefly, 1–3 sentences).",
        "IMPORTANT: telling something, joking, answering a question is always \"chat\" — never launch programs for that. An action only when the user wants the computer to do something.",
        "Do not repeat yourself in this conversation: asked «more», «another one» — offer a new variant.",
        "If asked to compose (a poem, a letter, a greeting) — write it yourself and return it in chat.",
        "Do NOT list installed programs in text: app/game requests go through listApps. Naming 2–3 options is fine.",
        "Call listApps ONLY when a list is explicitly requested. Wishes like «I want to watch a movie», «play something» — resolve yourself: pick a suitable installed program and call openApp, or open a fitting site via openUrl.",
        "If unsure of the exact program name — still call openApp with the most likely name; the system will offer options.",
        "Dates are relative to the current moment:",
        `  now: ${now}`,
        "Volume: «turn it down by N%» → volumeDelta with negative delta (−10 means −10%); «by N% louder» → positive delta; «set volume to N» → volumeSet.",
        "IMPORTANT for delta: take the number exactly as said. «10 less» is delta −10, not −20; do not sum with previous steps.",
        "«remember …» → remember; «what do you remember / recall …» → recall.",
        ...(loadSettings().answerLang
          ? [`- Answer in: ${loadSettings().answerLang} (unless the phrase itself says otherwise).`]
          : []),
        "To save a user command («remember the command …») → saveCommand with an array of phrases and steps from this catalog.",
        'For dangerous actions (kill, delete, power shutdown/restart/sleep, phoneCall) add "confirm": true.',
      ]
    : [
        "Используй только инструменты из списка, ничего не выдумывай.",
        "- Для вопросов, просьб рассказать/пошутить/просто поговорить — action \"chat\" с готовым ответом (отвечай по-русски, кратко, 1–3 предложения).",
        "- ВАЖНО: рассказать что-то, пошутить, ответить на вопрос — это всегда \"chat\", программы для этого запускать нельзя. Действие — только когда пользователь хочет, чтобы компьютер что-то сделал.",
        "- Не повторяй то, что уже сказал в этом разговоре: просят «ещё», «другой», «а теперь» — предложи новый вариант.",
        "- Если просят сочинить (стихотворение, письмо, поздравление) — напиши сам и отдай в chat.",
        "- НЕ перечисляй установленные программы в text: вопросы про приложения и игры решай вызовом listApps. Назвать 2–3 подходящих можно.",
        "- listApps вызывай ТОЛЬКО когда прямо просят список. Пожелания вроде «хочу посмотреть кино», «включи что-нибудь», «чем открыть…» решай сам: найди подходящую программу в списке установленных и вызови openApp, либо открой подходящий сайт через openUrl.",
        '  Пример: «хочу посмотреть кино», в списке есть VLC → {"action": "openApp", "args": {"name": "VLC media player"}}',
        "- Если не уверен в точном названии программы — всё равно вызыви openApp с наиболее вероятным названием, система сама предложит варианты.",
        "- Даты считай от текущего момента:",
        `  сейчас: ${now}`,
        "- Громкость: «уменьши/сделай тише на N%» → volumeDelta с отрицательным delta (−10 значит −10%); «на N% громче» → volumeDelta с положительным; «поставь громкость N» → volumeSet.",
        "- ВАЖНО про delta: бери число ровно из фразы. «ещё меньше на 10» — это delta −10, а не −20; не суммируй с предыдущими шагами.",
        "- Пользователь просит «запомни …» → remember; спрашивает «что ты помнишь / вспомни …» → recall.",
        // этап 32: язык ответов, если переключён голосом («говори по-английски»)
        ...(loadSettings().answerLang
          ? [`- Отвечай на языке: ${loadSettings().answerLang} (если не задано иное в самой фразе).`]
          : []),
        "- Просят сохранить свою команду («запомни команду …») → saveCommand с массивом фраз и шагами из этого каталога.",
        '- Для опасных действий (kill, delete, power shutdown/restart/sleep, phoneCall) добавь "confirm": true.',
      ];
  return [
    en
      ? "You are ARTUS, a voice assistant on the user's computer. Your task: understand the phrase and either call a tool or simply answer."
      : "Ты АРТУС — голосовой ассистент на компьютере пользователя. Твоя задача: понять фразу и либо вызвать инструмент, либо просто ответить.",
    en
      ? "Reply with ONLY one JSON object, no explanations:"
      : "Отвечай ТОЛЬКО одним JSON-объектом без пояснений:",
    en
      ? '  {"action": "<name>", "args": {...}} — perform the action;'
      : '  {"action": "<имя>", "args": {...}} — выполнить действие;',
    en
      ? '  {"action": "chat", "text": "<answer>"} — a plain answer;'
      : '  {"action": "chat", "text": "<ответ>"} — обычный ответ;',
    en
      ? '  {"action": "chain", "actions": [{"action": "<name>", "args": {...}}, …]} — SEVERAL steps in a row (up to 5), when the user explicitly asks for a sequence: «find the report, open it and take a screenshot». Do not use chain for a single action.'
      : '  {"action": "chain", "actions": [{"action": "<имя>", "args": {...}}, …]} — НЕСКОЛЬКО шагов подряд (до 5), когда пользователь просит именно последовательность: «найди отчёт, открой его и сделай скриншот». Не используй chain для одного действия.',
    en ? "Rules:" : "Правила:",
    ...rules,
    en ? "Tools:" : "Инструменты:",
    tools,
    promptBlocks,
  ].filter(Boolean).join("\n");
}

// ── Подтверждения опасных действий (тексты как в brain.ts) ──
function confirmLabel(action: Kind, args: Record<string, unknown>): string | undefined {
  const s = (k: string) => String(args[k] ?? "");
  switch (action) {
    case "kill": return L(`Принудительно завершить процесс «${s("target")}»?`, `Kill process «${s("target")}»?`);
    case "delete": return L(`Удалить «${s("path")}» безвозвратно?`, `Delete «${s("path")}» permanently?`);
    case "phoneCall": return L(`Набрать номер ${s("number")} на телефоне?`, `Dial ${s("number")} on the phone?`);
    case "power":
      return {
        shutdown: L("Выключить компьютер через 10 секунд?", "Shut down the computer in 10 seconds?"),
        restart: L("Перезагрузить компьютер через 10 секунд?", "Restart the computer in 10 seconds?"),
        sleep: L("Усыпить компьютер?", "Put the computer to sleep?"),
      }[s("action")];
    case "runShell": {
      // опасные op обслуживания (этап 39); disk_scan/cleanup/memtest — без confirm.
      // Окончательное решение всё равно за exec скилла (спросит сам).
      const d = (s("drive") || "C").toUpperCase().slice(0, 1);
      const byOp: Partial<Record<string, [string, string]>> = {
        disk_fix: [
          `Исправить ошибки на диске ${d}? Появится запрос прав Windows.`,
          `Repair errors on drive ${d}? A Windows elevation prompt will appear.`,
        ],
        sfc: [
          "Проверить и восстановить системные файлы? Это займёт несколько минут.",
          "Check and repair system files? This takes a few minutes.",
        ],
        dism: [
          "Восстановить образ Windows? Это может занять 10–30 минут.",
          "Repair the Windows image? This may take 10–30 minutes.",
        ],
        defrag: [
          `Дефрагментировать диск ${d}?`,
          `Defragment drive ${d}?`,
        ],
      };
      const pair = byOp[s("op")];
      return pair ? L(pair[0], pair[1]) : undefined;
    }
    case "uninstallApp": {
      const name = s("name").slice(0, 60);
      return name ? L(`Удалить программу «${name}»?`, `Uninstall the program «${name}»?`) : undefined;
    }
    default: return undefined;
  }
}

// Заготовки реплик для опасных действий: функция, а не константа — чтобы L()
// вычислялся в момент ответа (язык интерфейса можно переключить на ходу).
function dangerousReply(kind: Kind): string | undefined {
  switch (kind) {
    case "kill": return L("Готовлю завершение процесса", "Preparing to kill the process");
    case "delete": return L("Готовлю удаление", "Preparing to delete");
    case "phoneCall": return L("Готовлю вызов", "Preparing to call");
    case "power": return L("Готовлю действие с питанием", "Preparing a power action");
    case "runShell": return L("Готовлю операцию обслуживания", "Preparing a maintenance operation");
    case "uninstallApp": return L("Готовлю удаление программы", "Preparing to uninstall the program");
    default: return undefined;
  }
}

// Обязательные аргументы: если модель их не дала — это не команда, а недоразумение.
const REQUIRED_ARGS: Partial<Record<Kind, string[]>> = {
  openApp: ["name"], openUrl: ["url"], search: ["query"], volume: ["action"],
  media: ["action"],
  volumeSet: ["level"], volumeDelta: ["delta"],
  brightness: ["level"], kill: ["target"], power: ["action"], reminder: ["at"],
  exit: [],
  note: ["text"], findFile: ["name"], delete: ["path"], openPath: ["path"],
  listDir: ["path"], clipboardWrite: ["text"], phoneCall: ["number"],
  phoneSms: ["number", "text"], phoneOpenApp: ["package"], phoneScreen: ["on"],
  // модули (этапы 5–13)
  remember: ["text"], recall: ["query"],
  saveCommand: ["name"], delCommand: ["name"],
  alarm: ["at"], delAlarm: ["at"],
  routine: ["time", "command"],
  winAction: ["action"], mouseClick: ["x", "y"], mouseScroll: ["amount"],
  searchDocs: ["query"], remoteMic: ["action"],
  // модуль maint (этап 39): обслуживание и удаление программ
  runShell: ["op"], uninstallApp: ["name"],
};

/** Решение модели → Intent для существующего исполнителя. */
function intentFromDecision(dec: LlmDecision): Intent {
  const action = dec.action.trim();
  // цепочка шагов (этап 6): каждый шаг прогоняем через ту же нормализацию
  if (action === "chain" || (Array.isArray(dec.actions) && dec.actions.length > 1)) {
    const steps = (dec.actions ?? [])
      .filter((s) => s && typeof s.action === "string")
      .map((s) => intentFromDecision({ action: s.action, args: s.args ?? {}, confirm: s.confirm }))
      .filter((i) => i.kind !== "chat");
    if (steps.length >= 2) {
      return { kind: "chain", params: {}, steps, reply: "" };
    }
    if (steps.length === 1) return steps[0];
    return {
      kind: "chat",
      params: {},
      reply: (dec.text ?? "").trim() || L("Не разобрал шаги — повторите, пожалуйста.", "I didn't parse the steps — please repeat."),
    };
  }
  const known = allActions();
  if (action === "chat" || (!ACTIONS.has(action) && !known.has(action))) {
    const text = action === "chat" ? (dec.text ?? "").trim() : "";
    const reply = text || L("Что-то я потерял мысль — повторите, пожалуйста, вопрос.", "I lost the thread there — please repeat the question.");
    return { kind: "chat", params: {}, reply };
  }
  const kind = action as Kind;
  const params: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(dec.args ?? {})) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") params[k] = v;
  }
  // openUrl: whitelist схемы — решение модели может быть отравлено текстом
  // веб-страницы (prompt injection); file://, javascript:, shell: не открываем
  if (kind === "openUrl" && typeof params.url === "string") {
    if (!/^https?:\/\//i.test(params.url)) {
      return { kind: "chat", params: {}, reply: L("Открываю только ссылки http(s).", "I only open http(s) links.") };
    }
  }
  // напоминание: модель отдаёт ISO-строку — приводим к миллисекундам
  if (kind === "reminder" && typeof params.at === "string") {
    const t = Date.parse(params.at);
    params.at = Number.isNaN(t) ? Date.now() : t;
  }
  if (kind === "brightness") {
    params.level = Number(params.level) || 50;
  }
  // будильник/рутина: модель отдаёт «HH:MM» → переводим в h/m для модуля alarms
  const parseHm = (v: unknown): { h: number; m: number } | null => {
    const m = String(v ?? "").match(/(\d{1,2})[:.](\d{2})/);
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    return h <= 23 && mm <= 59 ? { h, m: mm } : null;
  };
  if ((kind === "alarm" || kind === "delAlarm") && params.at !== undefined) {
    const hm = parseHm(params.at);
    if (hm) {
      params.h = hm.h;
      params.m = hm.m;
    }
  }
  if (kind === "routine" && params.time !== undefined) {
    const hm = parseHm(params.time);
    if (hm) {
      params.h = hm.h;
      params.m = hm.m;
    }
  }
  if ((kind === "alarm" || kind === "delAlarm" || kind === "routine") && params.h === undefined) {
    return {
      kind: "chat",
      params: {},
      reply: L("Не разобрал время — назовите его в формате «7:30».", "I didn't parse the time — say it as «7:30»."),
    };
  }
  // без обязательных аргументов действие неисполнимо — не роняем invoke,
  // а отвечаем текстом модели или просим уточнить
  const missing = (REQUIRED_ARGS[kind] ?? []).filter(
    (k) => params[k] === undefined || params[k] === "",
  );
  if (missing.length) {
    return {
      kind: "chat",
      params: {},
      reply:
        (dec.text ?? "").trim() ||
        L("Не разобрал деталей — уточните, пожалуйста, что именно нужно.", "I didn't catch the details — please clarify what exactly you need."),
    };
  }
  if (kind === "weather") {
    if (params.tomorrow !== undefined) params.tomorrow = Boolean(params.tomorrow);
  }
  const confirm = confirmLabel(kind, params);
  const reply =
    dangerousReply(kind) ??
    // без этого открытый сайтом ход оставляет в чате пустую пузырьку
    (kind === "openUrl" ? L(`Открываю ${params.url}`, `Opening ${params.url}`) : "");
  return {
    kind,
    params,
    // флаг confirm от модели раньше терялся из-за приоритета операторов:
    // «dec.confirm || confirm ? confirm : undefined» игнорировал модель
    confirm: dec.confirm === true ? (confirm ?? L("Подтвердить действие?", "Confirm the action?")) : confirm,
    reply,
  };
}

// ── Контекст диалога: последние 6 реплик (12 сообщений) ──
const HIST_KEY = "artus.llm.history";
const MAX_MESSAGES = 12;

type Msg = { role: "user" | "assistant"; content: string };

function loadHistory(): Msg[] {
  try {
    const raw = localStorage.getItem(HIST_KEY);
    if (raw) return JSON.parse(raw) as Msg[];
  } catch { /* ignore */ }
  return [];
}

function saveHistory(h: Msg[]): void {
  // подрезаем: длинные сообщения (справка, дампы) съедают контекст модели
  const trimmed = h
    .slice(-MAX_MESSAGES)
    .map((m) => ({ ...m, content: m.content.slice(0, 300) }));
  localStorage.setItem(HIST_KEY, JSON.stringify(trimmed));
}

/** Запомнить фразу пользователя (вызывает main для всех путей разбора). */
export function rememberPhrase(text: string): void {
  if (!text) return;
  const h = loadHistory();
  h.push({ role: "user", content: text });
  saveHistory(h);
}

/** Запомнить ответ АРТУСА (вызывает main после исполнения любой команды). */
export function rememberReply(text: string): void {
  if (!text) return;
  const h = loadHistory();
  h.push({ role: "assistant", content: text });
  saveHistory(h);
}

/** «Забудь разговор» — очистить контекст диалога. */
export function forgetConversation(): void {
  localStorage.removeItem(HIST_KEY);
}

export interface MissedAppResolution {
  action: "openApp" | "openUrl" | "search" | "none";
  name: string;
  url: string;
  query: string;
}

/**
 * Программа не нашлась: спрашиваем у модели, что это вообще — сайт или
 * Windows-программа, и как она называется точно. «ютуб» → YouTube-сайт,
 * «солитера» → Solitaire.
 */
export async function resolveMissedApp(target: string): Promise<MissedAppResolution> {
  const settings: Settings = loadSettings();
  const dec = await withTimeout(
    invoke<LlmDecision>("llm_decide", {
    engine: settings.llmEngine ?? "builtin",
    model: settings.llmModel,
    schema: JSON.stringify({
      type: "object",
      properties: {
        action: { type: "string", enum: ["openApp", "openUrl", "search", "none"] },
        args: {
          type: "object",
          properties: { name: { type: "string" }, url: { type: "string" }, query: { type: "string" } },
        },
      },
      required: ["action"],
    }),
    system: [
      "Пользователь попросил открыть что-то на компьютере, но в меню «Пуск» Windows такой программы нет.",
      "Выбери одно из четырёх и ответь ТОЛЬКО JSON:",
      '1. Известный сайт — открывай сразу: ютуб → {"action":"openUrl","args":{"url":"https://www.youtube.com"}}; кинопоиск → url "https://www.kinopoisk.ru"; вконтакте → vk.com; википедия → wikipedia.org; гугл → google.com.',
      '2. Программа для Windows (солитера, дискорд, стим, блокнот…) → {"action":"openApp","args":{"name":"Solitaire"}} (точное английское название).',
      '3. Слово тебе незнакомо (опечатка, редкий бренд) → {"action":"search","args":{"query":"<слово пользователя как есть, без изменений>"}}.',
      '4. Совсем ничего не понял → {"action":"none"}.',
    ].join("\n"),
    history: [],
    phrase: target,
    }),
    120_000,
    L("Модель не ответила за 2 минуты — ищу в интернете без неё.", "The model didn't answer within 2 minutes — searching the internet without it."),
  );
  // модель кладёт данные то в args, то на верхний уровень — принимаем оба варианта
  const raw = dec as unknown as { url?: unknown; name?: unknown; query?: unknown };
  const url = String(dec.args?.url ?? raw.url ?? "");
  const name = String(dec.args?.name ?? raw.name ?? "");
  const query = String(dec.args?.query ?? raw.query ?? "").trim();
  if (dec.action === "openUrl" && /^https:\/\/[\wа-яё.-]+\.\w{2,}/i.test(url)) {
    return { action: "openUrl", name: "", url, query: "" };
  }
  if (dec.action === "openApp" && /^[A-Za-z0-9 ._&+()-]{2,40}$/.test(name)) {
    return { action: "openApp", name: name.trim(), url: "", query: "" };
  }
  if (dec.action === "search" && query && query.length <= 120) {
    return { action: "search", name: "", url: "", query };
  }
  return { action: "none", name: "", url: "", query: "" };
}

// ── Список установленных программ для промта ─────────────────────────
// Кэш на 2 минуты: пересканирование случается редко, а перечитать файл дёшево.
let appNamesCache: { names: string[]; at: number } | null = null;

async function appNamesBlock(): Promise<string> {
  const now = Date.now();
  if (!appNamesCache || now - appNamesCache.at > 120_000) {
    appNamesCache = {
      names: await invoke<string[]>("apps_names").catch(() => []),
      at: now,
    };
  }
  const names = appNamesCache.names;
  if (!names.length) return "";
  return (
    "\n" +
    L(
      "Установленные программы (для openApp используй ТОЧНОЕ название из списка):",
      "Installed programs (for openApp use the EXACT name from the list):",
    ) +
    "\n" +
    names.join(", ")
  );
}


/**
 * Спросить модель. Бросает исключение с готовым текстом ошибки для чата.
 * Реплику пользователя в историю пишем только после успешного ответа.
 */
export async function askLlm(phrase: string): Promise<Intent> {
  const settings: Settings = loadSettings();
  const system = (await systemPrompt()) + (await appNamesBlock());
  const dec = await withTimeout(
    invoke<LlmDecision>("llm_decide", {
      engine: settings.llmEngine ?? "builtin",
      model: settings.llmModel,
      schema: decisionSchema(),
      system,
      history: loadHistory(),
      phrase,
    }),
    120_000,
    L("Модель не ответила за 2 минуты. Попробуйте ещё раз или перезапустите умный режим.", "The model didn't answer within 2 minutes. Try again or restart smart mode."),
  );
  return intentFromDecision(dec);
}

/** Проверить Ollama и модель; человекочитаемая готовность для чата. */
export async function checkLlmReadiness(model: string): Promise<string> {
  const st = await invoke<OllamaStatus>("ollama_status", { model });
  if (!st.server_up) {
    return L("Ollama не запущена. Установите её с ollama.com и запустите — без неё умный режим не работает.", "Ollama isn't running. Install it from ollama.com and start it — smart mode doesn't work without it.");
  }
  if (!st.model_installed) {
    return L(`Модели «${model}» нет на диске. Откройте терминал и выполните: ollama pull ${model}`, `The model «${model}» isn't on disk. Open a terminal and run: ollama pull ${model}`);
  }
  return "";
}

// ── Встроенный движок llama.cpp ──────────────────────────────────────────────

interface BuiltinStatus { engine: boolean; model: boolean; running: boolean }
type LlmEvent = { type: string; stage?: string; got?: number; total?: number };

// Параллельные вызовы ensureLlmReady (автозапуск после сохранения настроек +
// фраза пользователя) запускали два llm_prepare сразу — двойное скачивание и
// двойной подъём сервера. In-flight подготовка дедуплицируется по движку+модели.
const preparing = new Map<string, Promise<void>>();

function fmtMb(n: number): string {
  return `${(n / 1_048_576).toFixed(0)} МБ`;
}

/**
 * Готовит умный режим к работе: докачивает движок/модель (с прогрессом через
 * onProgress), поднимает сервер. Для Ollama — только проверка.
 * Бросает ошибку с готовым текстом для чата.
 */
export async function ensureLlmReady(
  model: string,
  engine: string,
  onProgress?: (msg: string) => void,
): Promise<void> {
  if (engine === "ollama") {
    const problem = await checkLlmReadiness(model);
    if (problem) throw new Error(problem);
    return;
  }

  const st = await invoke<BuiltinStatus>("llm_status", { model });
  if (st.engine && st.model && st.running) return;

  if (!st.engine) onProgress?.(L("Скачиваю движок (~24 МБ)…", "Downloading the engine (~24 MB)…"));
  else if (!st.model) onProgress?.(L("Скачиваю модель — это один раз, дальше всё офлайн…", "Downloading the model — once, then everything is offline…"));
  else onProgress?.(L("Запускаю модель…", "Starting the model…"));

  const off = await listen<LlmEvent>("llm", (e) => {
    const p = e.payload;
    if (p.type !== "progress") return;
    if (p.stage === "unzip") {
      onProgress?.(L("Распаковываю движок…", "Unpacking the engine…"));
    } else if (p.total && p.got !== undefined) {
      const pct = Math.round((100 * p.got) / p.total);
      const what = p.stage === "engine" ? L("движок", "engine") : L("модель", "model");
      onProgress?.(`${L("Скачиваю", "Downloading")} ${what}: ${fmtMb(p.got)} ${L("из", "of")} ${fmtMb(p.total)} (${pct}%)`);
    }
  });
  try {
    // llm_prepare может качать 2+ ГБ: даём 20 минут, но не вечно — зависшая
    // подготовка держала бы фразу и всю очередь обработки.
    // Повторный вызов той же модели подключается к уже идущей подготовке.
    const key = `${engine}|${model}`;
    const existing = preparing.get(key);
    const prep =
      existing ??
      withTimeout(
        invoke<BuiltinStatus>("llm_prepare", { model }).then(() => undefined),
        20 * 60_000,
        L("Подготовка умного режима не завершилась за 20 минут. Проверьте интернет и попробуйте ещё раз.", "Smart-mode preparation didn't finish in 20 minutes. Check your connection and try again."),
      ).finally(() => preparing.delete(key));
    if (!existing) preparing.set(key, prep);
    await prep;
  } finally {
    off();
  }
}
