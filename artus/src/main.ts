import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { parse, fixLayout, type Intent } from "./brain";
import { loadSettings, saveSettings, type Settings } from "./settings";
import { getSecret, setSecret, initSecrets } from "./secrets";
import { speak, stopSpeaking, resetPiperEnCache } from "./tts";
import { SpeechInput } from "./stt";
import { addReminder, setReminderHandler } from "./reminders";
import { setState } from "./core";
import { cancelChain } from "./core";
import { initNeural } from "./neural";
import { askLlm, ensureLlmReady, forgetConversation, rememberPhrase, rememberReply, resolveMissedApp } from "./llm";
import { memoryAdd, memoryClear, memoryLookup, type MemoryEntry } from "./memory";
import { numToRu, numToRuGen, plural, percents } from "./ru-speech";
import { artusVoice } from "./gender";
import { L, getLang, applyStaticI18n, resetLangCache, syncBackendLang } from "./i18n";
import { helpText, helpHtml } from "./help";
import { duckWhileListening, duckListenDone } from "./radioPlayer";
import * as skills from "./skills";

// ── DOM ────────────────────────────────────────────────
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// Диагностика ошибок JS: падение в окне настроек раньше было «белым экраном»
// без объяснений — теперь любая ошибка попадает в журнал АРТУСА (notes.md).
function reportJsError(where: string, e: unknown): void {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
  console.error(`[${where}]`, e);
  void invoke("append_note", { text: `\n\n[JS:${where}] ${msg.slice(0, 1200)}` }).catch(() => {});
}
window.addEventListener("error", (e) => reportJsError("error", e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => reportJsError("rejection", e.reason));

const chat = $<HTMLElement>("chat");
const input = $<HTMLInputElement>("input");
const statusLine = $("statusLine");
const confirmBar = $<HTMLElement>("confirmBar");
const confirmText = $("confirmText");
const settingsPanel = $<HTMLElement>("settingsPanel");
const chatPanel = $<HTMLElement>("chatPanel");

// Окно настроек И окно справки грузят этот же файл: режим определяем по МЕТКЕ
// окна (надёжно, без #fragment в URL). В этих окнах живёт только их панель,
// весь остальной код главного окна (голос, чат, события) не выполняется.
const IS_HELP = getCurrentWindow().label === "help";
const IS_SETTINGS =
  IS_HELP ||
  getCurrentWindow().label === "settings" ||
  location.hash === "#settings";
if (IS_SETTINGS) document.body.classList.add("settings-mode");

// этап 33: перерисовка статических текстов при смене языка на лету.
// Правило AGENTS.md — переключение меняет ВСЁ затронутое сразу, поэтому
// слушают и настройки/справка, и главное окно (подписи, чипы-подсказки)
void listen("ui-lang", () => {
  applyStaticI18n();
  if (IS_SETTINGS || IS_HELP) {
    if (IS_HELP) $<HTMLElement>("helpPanel").innerHTML = helpHtml();
  } else {
    renderSuggestions();
  }
});

// Память позиции главного окна: перетащил → закрыл → открылось там же.
// Сохраняем с debounce при перемещении; кривые координаты (отключённый монитор)
// отбрасываем — окно останется на месте по умолчанию.
if (!IS_SETTINGS) {
  const cur = getCurrentWindow();
  void import("@tauri-apps/api/dpi").then(({ PhysicalPosition }) => {
    try {
      const raw = localStorage.getItem("artus.winpos");
      if (raw) {
        const { x, y } = JSON.parse(raw) as { x: number; y: number };
        if (Number.isFinite(x) && Number.isFinite(y) && x > -80 && y > -80 && x < 16000 && y < 16000) {
          void cur.setPosition(new PhysicalPosition(Math.round(x), Math.round(y)));
        }
      }
    } catch {
      // нет сохранённой позиции — не критично
    }
    let posTimer = 0;
    void cur.onMoved(({ payload }) => {
      window.clearTimeout(posTimer);
      posTimer = window.setTimeout(() => {
        try {
          localStorage.setItem("artus.winpos", JSON.stringify({ x: payload.x, y: payload.y }));
        } catch {
          // localStorage недоступен — не критично
        }
      }, 300);
    });
  });
}

// Чат главного окна скрыт по умолчанию: показывается командой «покажи свой чат».
// Окно меняет размер: компактный оверлей ↔ окно с чатом. Перетаскивание за
// анимацию работает всегда; режим «пропускай клики» включается голосом отдельно.
let chatVisible = false;
let passClicks = false; // «пропускай клики» — оверлей не мешает рабочему столу

const OVERLAY_SIZE = { w: 460, h: 500 };
const CHAT_SIZE = { w: 560, h: 800 };

async function applyChatVisible(): Promise<void> {
  chatPanel.classList.toggle("hidden", !chatVisible);
  try {
    const { LogicalSize } = await import("@tauri-apps/api/dpi");
    const s = chatVisible || pending !== null ? CHAT_SIZE : OVERLAY_SIZE;
    await getCurrentWindow().setSize(new LogicalSize(s.w, s.h));
  } catch {
    // без разрешения на изменение размера — остаёмся в исходном
  }
  try {
    await getCurrentWindow().setIgnoreCursorEvents(passClicks && !chatVisible);
  } catch {
    // без разрешения — окно кликабельно (перетаскивание работает)
  }
}

// Нейро-ядро
if (!IS_SETTINGS) initNeural($<HTMLCanvasElement>("neural"));

let settings: Settings = loadSettings();
// язык пользовательских строк Rust-команд — синхронизируем при старте
syncBackendLang();
// секреты (sttKey/haToken) — в DPAPI-хранилище Rust: грузим кэш и мигрируем
// из localStorage ДО заполнения формы и первых обращений к ключам
void initSecrets();
// ── Диагностика зависаний: метки этапов + heartbeat в debug.log ─────────────
// heartbeat живёт в webview-процессе: если он продолжает писать, а окно
// «Не отвечает» — встал РУСТОВСКИЙ главный поток; если и heartbeat встал —
// webview тоже. Время последней записи = момент остановки.
const trace = (m: string): void => void invoke("debug_trace", { msg: m }).catch(() => {});
trace(`frontend: main.ts loaded, window=${getCurrentWindow().label}`);
setInterval(() => trace(`heartbeat ${new Date().toISOString().slice(11, 19)}`), 60_000);
let pending: { label: string; resolve: (yes: boolean) => void } | null = null;
const mic = new SpeechInput();
let lastArtus = "";
let settingsPanelWasLlmOn = settings.llmMode === "on";

// Контекст для модулей (skills): ответ, подтверждения, исполнение, журнал.
const skillCtx: skills.SkillContext = {
  reply,
  addMsg,
  typing,
  askConfirm,
  runIntent: (intent) => execute(intent),
  logChat,
  get settings() {
    return settings;
  },
  /** Окно выбора с нумерованным списком + выбор голосом («1», «первый»). */
  offerOptions(labels: string[], intents: Intent[]): void {
    setPendingOptions(labels.map((label, i) => ({
      label,
      run: async () => {
        await execute(intents[i]);
      },
    })));
    localStorage.setItem("artus.picker.items", JSON.stringify(labels));
    localStorage.setItem("artus.picker.title", L("Выберите вариант", "Pick an option"));
    void invoke("open_picker", { title: L("Выберите вариант", "Pick an option"), items: labels }).catch((e) => {
      // окно не открылось (занято/запрещено) — выбор остаётся голосовым
      console.warn("open_picker:", e);
    });
  },
};

// Контекст выбора программы: «плеер» → список вариантов → «2» / «второй» / «Iptvplayer»
interface AppOption { name: string; kind: string; path: string }
interface LaunchOutcome { status: "launched" | "options" | "not_found"; message: string; options: AppOption[] }
/** Вариант нумерованного выбора: подпись для окна/голоса + действие. */
interface PendingOption { label: string; run: () => Promise<void> }
let pendingOptions: PendingOption[] | null = null;
let pendingOptionsTimer = 0;
let appsOffset = 0;

/** Запомнить варианты программ на 60 секунд: живущий вечно список ловил
 *  случайные совпадения по подстроке из любых поздних фраз. */
function setPendingOptions(opts: PendingOption[]): void {
  pendingOptions = opts;
  window.clearTimeout(pendingOptionsTimer);
  pendingOptionsTimer = window.setTimeout(() => {
    pendingOptions = null;
  }, 60_000);
}

// ── Журнал ─────────────────────────────────────────────
function logChat(kind: "user" | "artus", text: string, ok: boolean, detail = ""): void {
  // окно настроек не пишет журнал — иначе всё задвоится
  if (IS_SETTINGS) return;
  void invoke("log_command", { text, ok, kind, detail }).catch(() => {});
}

// ── Рендер чата ────────────────────────────────────────
function scrollDown(): void {
  chat.scrollTop = chat.scrollHeight;
}

function addMsg(role: "user" | "artus", text: string, cls = ""): HTMLElement {
  if (role === "artus") text = artusVoice(text); // женский голос → женский род
  const div = document.createElement("div");
  div.className = `msg ${role} ${cls}`;
  div.textContent = text;
  chat.appendChild(div);
  // длинная сессия: старые сообщения выносим из DOM, иначе сотни узлов тормозят рендер
  while (chat.children.length > 200) chat.firstElementChild?.remove();
  scrollDown();
  if (role === "artus") {
    lastArtus = text; // для контекста диалога LLM
    // журнал ведём для всех ответов, кроме временных (прогресс скачивания)
    if (!cls.includes("progress")) logChat("artus", text, !cls.includes("error"));
    // оценка 👍/👎 — только на содержательных ответах
    if (!cls.includes("progress") && text.trim() && lastInteractionForButtons) {
      attachFeedback(div, text);
    }
  }
  return div;
}

/** Снимок последнего взаимодействия для кнопок 👍/👎 под ответом. */
let lastInteractionForButtons: { phrase: string; intent: Intent | null } | null = null;
let lastInteraction: { phrase: string; intent: Intent | null; reply: string } | null = null;

function attachFeedback(msgDiv: HTMLElement, text: string): void {
  const snap = lastInteractionForButtons;
  if (!snap) return;
  const fb = document.createElement("div");
  fb.className = "fb";
  const mk = (icon: string, title: string, mark: "like" | "dislike"): HTMLButtonElement => {
    const b = document.createElement("button");
    b.textContent = icon;
    b.title = title;
    b.addEventListener("click", () => {
      const entry: MemoryEntry = {
        phrase: snap.phrase,
        kind: snap.intent?.kind ?? "chat",
        params: snap.intent?.params ?? {},
        reply: text,
        mark,
        ts: Date.now(),
      };
      void memoryAdd(entry).catch(() => {});
      const done = document.createElement("span");
      done.textContent = mark === "like" ? L("запомнил ✓", "saved ✓") : L("отметил как ошибку", "marked as an error");
      done.className = "fb-note";
      fb.replaceWith(done);
    });
    return b;
  };
  fb.appendChild(mk("👍", L("Верно — запомнить это действие", "Correct — remember this action"), "like"));
  fb.appendChild(mk("👎", L("Неверно — пометить как ошибку", "Wrong — mark as an error"), "dislike"));
  msgDiv.appendChild(fb);
}

function addImage(dataUrl: string): void {
  const div = addMsg("artus", L("Экран телефона:", "Phone screen:"));
  const img = document.createElement("img");
  img.src = dataUrl;
  div.appendChild(img);
}

function typing(on: boolean): void {
  const existing = chat.querySelector(".typing");
  existing?.remove();
  if (on) {
    const div = document.createElement("div");
    div.className = "msg artus typing";
    div.innerHTML = "<span></span><span></span><span></span>";
    chat.appendChild(div);
    scrollDown();
    // авто-возврат в «готов» через 3 минуты — защита от вечного «думаю»,
    // если что-то зависло и не вызвало typing(false)
    setState("thinking", 180000);
  }
}

function reply(text: string, cls = "", spoken = ""): void {
  const hasText = text.trim().length > 0;
  const hasSpoken = spoken.trim().length > 0;
  // пустой текст И пустая озвучка = пустая пузырька + статус, который некому сбросить
  if (!hasText && !hasSpoken) return;
  if (hasText) addMsg("artus", text, cls);
  if (cls.includes("error")) setState("error", 2600);
  speak(spoken || text);
}

function setStatus(s: string): void {
  statusLine.textContent = `${L("личный ассистент", "personal assistant")} · ${s}`;
}

// ── Прогресс подготовки умного режима (скачивание движка/модели) ──────
let llmProgressEl: HTMLElement | null = null;

function llmProgress(msg: string): void {
  if (!llmProgressEl) {
    llmProgressEl = addMsg("artus", msg);
    llmProgressEl.classList.add("progress");
  } else {
    llmProgressEl.textContent = msg;
    scrollDown();
  }
}

function llmProgressDone(): void {
  llmProgressEl?.remove();
  llmProgressEl = null;
}

// ── Подтверждение опасных действий ─────────────────────
// Promise<boolean>: модули-цепочки (этап 6) ожидают ответ, ядро — тоже.
function askConfirm(label: string): Promise<boolean> {
  // новый вопрос отменяет предыдущий: без этого старый resolve терялся бы
  // навсегда, и цепочка, его ожидающая, зависала бы
  if (pending) {
    const prev = pending;
    pending = null;
    cancelChain();
    prev.resolve(false);
  }
  return new Promise((resolve) => {
    pending = { label, resolve };
    confirmText.textContent = label;
    // подтверждение живёт в панели чата — покажем её, иначе не кликнуть
    chatVisible = true;
    void applyChatVisible();
    confirmBar.classList.remove("hidden");
    speak(L("Подтвердите действие", "Please confirm the action"));
  });
}

function resolveConfirm(yes: boolean): void {
  confirmBar.classList.add("hidden");
  const action = pending;
  pending = null;
  if (!action) return;
  if (yes) {
    action.resolve(true);
  } else {
    cancelChain(); // исполнитель цепочки остановится после текущего шага
    action.resolve(false);
    reply(L("Отменил.", "Cancelled."));
  }
}

// ── Утилиты форматирования ─────────────────────────────
function fmtBytes(kb: number): string {
  if (kb > 1_048_576) return `${(kb / 1_048_576).toFixed(1)} ГБ`;
  if (kb > 1024) return `${(kb / 1024).toFixed(0)} МБ`;
  return `${kb} КБ`;
}

interface ProcInfo { name: string; pid: number; mem_kb: number }
interface FoundFile { path: string; size_kb: number }
interface PhoneStatus { connected: boolean; serial: string; model: string; battery_level: number | null; charging: boolean | null }
interface SysInfo {
  cpu_load: number | null; mem_total_gb: number | null; mem_free_gb: number | null;
  battery_percent: number | null; battery_charging: boolean | null;
  user: string; computer: string;
}
interface LogEntry { ts: string; kind: string; text: string; ok: boolean; detail: string }

function serial(): string | null {
  return settings.phoneSerial.trim() || null;
}

// ── Микрофон: список устройств и проверка уровня ───────────────
function fillMicDevices(): Promise<void> {
  return invoke<string[]>("stt_devices")
    .then((devices) => {
      const sel = $<HTMLSelectElement>("setMic");
      sel.innerHTML = "";
      const def = document.createElement("option");
      def.value = "";
      def.textContent = L("Системный по умолчанию", "System default");
      sel.appendChild(def);
      for (const d of devices) {
        const opt = document.createElement("option");
        opt.value = d;
        opt.textContent = d;
        sel.appendChild(opt);
      }
      sel.value = devices.includes(settings.micDevice) ? settings.micDevice : "";
    })
    .catch(() => {
      // устройства недоступны — оставляем только системный по умолчанию
    });
}

function testMic(): void {
  const btn = $("setMicTest");
  btn.textContent = L("Слушаю… скажите что-нибудь", "Listening… say something");
  btn.setAttribute("disabled", "true");
  const dev = $<HTMLSelectElement>("setMic").value || null;
  void invoke<number>("stt_test", { device: dev })
    .then((peak) => {
      if (peak >= 5) {
        reply(L(`Слышу вас отлично (уровень ${peak}%). Микрофон работает.`, `I hear you perfectly (level ${peak}%). The microphone works.`), "ok");
      } else if (peak > 0) {
        reply(L(`Слышу очень тихо (${peak}%) — поднесите микрофон ближе или выберите другое устройство.`, `I hear you very quietly (${peak}%) — move the microphone closer or choose another device.`), "error");
      } else {
        reply(L("Ноль звука. Выберите другой микрофон или проверьте, что он включён в системе.", "Zero sound. Choose another microphone or check that it's enabled in the system."), "error");
      }
    })
    .catch((e) => reply(String(e), "error"))
    .finally(() => {
      btn.textContent = L("Проверить микрофон (скажи что-нибудь)", "Test microphone (say something)");
      btn.removeAttribute("disabled");
    });
}
$("setMicTest").addEventListener("click", () => testMic());

// ── Разрешение на сканирование программ ────────────────
async function handleAppsError(e: unknown): Promise<void> {
  if (String(e).includes("SCAN_NOT_ALLOWED")) {
    showPermissionDialog();
    reply(L("Нужно разрешение на сканирование программ — открыл запрос.", "I need permission to scan programs — I've opened the request."));
  } else {
    reply(String(e), "error");
  }
}

function showPermissionDialog(): void {
  // диалог требует клика — включаем события мыши на время диалога
  $<HTMLElement>("permissionDialog").classList.remove("hidden");
  void getCurrentWindow().setIgnoreCursorEvents(false).catch(() => {});
}

function hidePermissionDialog(): void {
  $<HTMLElement>("permissionDialog").classList.add("hidden");
  void applyChatVisible();
}

async function checkPermissionOnBoot(): Promise<void> {
  try {
    const allowed = await invoke<boolean | null>("get_apps_permission");
    if (allowed === null) {
      showPermissionDialog();
    }
  } catch {
    // не критично
  }
}

// ── Исполнитель намерений ──────────────────────────────
async function execute(intent: Intent): Promise<void> {
  // модули (этапы 5–13) обслуживают свои kind'ы сами
  const skillExec = skills.skillExecutor(intent.kind);
  if (skillExec) {
    await skillExec(intent, skillCtx);
    return;
  }
  const p = intent.params;
  switch (intent.kind) {
    case "greet":
      reply(intent.reply);
      break;

    // интерфейс АРТУСа: чат и настройки
    case "showChat":
      chatVisible = true;
      await applyChatVisible();
      reply(L("Чат открыт. «скрой свой чат» — уберу.", "Chat opened. Say «hide the chat» to hide it."), "ok");
      break;
    case "hideChat":
      chatVisible = false;
      await applyChatVisible();
      reply(L("Чат скрыл — работаю как оверлей. «покажи свой чат» — верну.", "Chat hidden — overlay mode. Say «show the chat» to bring it back."), "ok");
      break;
    case "openSettings":
      await invoke("open_settings").catch((e) => reply(String(e), "error"));
      break;
    case "openHelp":
      await invoke("open_help").catch((e) => reply(String(e), "error"));
      reply(L("Справка открыта", "Help opened"), "ok", L("Открыл справку", "Opened the help"));
      break;
    case "closeHelp":
      await invoke("close_help").catch((e) => reply(String(e), "error"));
      reply(L("Справку закрыл", "Help closed"), "ok", L("Выполняю", "Done"));
      break;
    case "overlayPass": {
      passClicks = intent.params.pass !== false;
      await applyChatVisible();
      reply(
        passClicks
          ? L("Пропускаю клики сквозь окно — перетаскивание отключится. «верни управление» — верну.", "Clicks pass through the window — dragging is disabled. Say «give me back control» to restore it.")
          : L("Управление окном вернул: можно перетаскивать за анимацию.", "Window control is back: you can drag it by the animation again."),
        "ok",
      );
      break;
    }

    case "help": {
      // этап 33: единый источник — src/help.ts (то же окно «справка»)
      addMsg("artus", helpText());
      speak(L("Показал список команд", "Here is the list of commands"));
      break;
    }

    case "time": {
      const t = new Date().toLocaleTimeString(getLang() === "en" ? "en-US" : "ru-RU", { hour: "2-digit", minute: "2-digit" });
      reply(L(`Сейчас ${t}`, `It's ${t}`));
      break;
    }

    case "date": {
      const offset = Number(p.offset ?? 0);
      const d = new Date(Date.now() + offset * 86_400_000);
      const when = offset === 1 ? L("Завтра", "Tomorrow") : offset === 2 ? L("Послезавтра", "Day after tomorrow") : offset === -1 ? L("Вчера", "Yesterday") : L("Сегодня", "Today");
      const formatted = d.toLocaleDateString(getLang() === "en" ? "en-US" : "ru-RU", {
        weekday: "long", day: "numeric", month: "long", year: offset === 0 ? "numeric" : undefined,
      });
      reply(`${when} — ${formatted}`);
      break;
    }

    case "openApp":
      typing(true);
      try {
        const tryLaunch = async (name: string): Promise<LaunchOutcome | null> => {
          const outcome = await invoke<LaunchOutcome>("open_app_smart", { name });
          if (outcome.status === "launched") {
            reply(outcome.message, "ok");
            logChat("artus", outcome.message, true, name);
            return null;
          }
          if (outcome.status === "options" && outcome.options.length > 0) {
            setPendingOptions(outcome.options.map((o) => ({
              label: o.name,
              run: async () => {
                const msg = await invoke<string>("launch_app", { kind: o.kind, path: o.path, name: o.name });
                reply(msg, "ok");
              },
            })));
            const lines = outcome.options.map((o, i) => `${i + 1}. ${o.name}`);
            const msg = `${outcome.message}\n\n${lines.join("\n")}\n\n${L("Скажите номер или название.", "Say the number or the name.")}`;
            addMsg("artus", msg);
            speak(L("Нашёл несколько похожих программ. Назовите номер или название.", "I found several similar programs. Say the number or the name."));
            return null;
          }
          return outcome; // not_found
        };

        let miss = await tryLaunch(String(p.name));
        if (miss && settings.llmMode === "on") {
          // нечёткий поиск не справился — спрашиваем у модели: сайт, программа или поиск
          try {
            const res = await resolveMissedApp(String(p.name));
            if (res.action === "openUrl") {
              addMsg("artus", L(`«${p.name}» — это сайт, открываю…`, `«${p.name}» is a website — opening…`), "progress");
              await openUrl(res.url);
              reply(L(`Открываю ${res.url}`, `Opening ${res.url}`), "ok");
              return;
            }
            if (res.action === "search") {
              // запрос — точное слово пользователя, а не пересказ модели
              addMsg("artus", L(`Не знаю такого — ищу в интернете: «${p.name}»…`, `I don't know that one — searching the web for «${p.name}»…`), "progress");
              reply(await invoke<string>("web_search", { query: String(p.name) }));
              return;
            }
            if (
              res.action === "openApp" &&
              res.name.toLowerCase() !== String(p.name).toLowerCase()
            ) {
              addMsg("artus", L(`Пробую найти как «${res.name}»…`, `Trying to find it as «${res.name}»…`), "progress");
              miss = await tryLaunch(res.name);
            }
          } catch {
            // модель недоступна — переходим к поиску в интернете
          }
        }
        if (miss) {
          // последний ручей: не тупим с «не нашёл», открываем поиск
          try {
            reply(await invoke<string>("web_search", { query: String(p.name) }));
          } catch {
            reply(miss.message, "error");
          }
        }
      } catch (e) {
        if (String(e).includes("SCAN_NOT_ALLOWED")) {
          showPermissionDialog();
          reply(L("Чтобы запускать любые программы, разрешите сканирование меню «Пуск».", "To launch any program, allow scanning of the Start menu."));
        } else {
          reply(String(e), "error");
        }
      } finally { typing(false); }
      break;

    case "listApps":
      typing(true);
      try {
        appsOffset = 0;
        const apps = await invoke<string[]>("list_apps", { offset: 0 });
        const lines = apps.map((a, i) => `${(i + 1).toString().padStart(2)}. ${a}`);
        addMsg("artus", L(`Программы ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`, `Programs ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`));
        logChat("artus", L(`Показал список программ (${apps.length})`, `Showed the program list (${apps.length})`), true);
        speak(L(`Показал первые ${apps.length} программ`, `Showed the first ${apps.length} programs`));
      } catch (e) {
        handleAppsError(e);
      } finally { typing(false); }
      break;

    case "nextApps":
      typing(true);
      try {
        const apps = await invoke<string[]>("list_apps", { offset: appsOffset + 80 });
        if (apps.length === 0) {
          reply(L("Это всё — дальше программ в индексе нет.", "That's all — no more programs in the index."));
        } else {
          appsOffset += 80;
          const lines = apps.map((a, i) => `${(appsOffset + i + 1).toString().padStart(2)}. ${a}`);
          addMsg("artus", L(`Программы ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`, `Programs ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`));
          logChat("artus", L(`Показал следующую страницу программ (${apps.length})`, `Showed the next page of programs (${apps.length})`), true);
          speak(L(`Следующие ${apps.length} программ`, `Next ${apps.length} programs`));
        }
      } catch (e) {
        handleAppsError(e);
      } finally { typing(false); }
      break;

    case "clearLog":
      try {
        reply(await invoke<string>("clear_log"), "ok");
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "openUrl":
      await openUrl(String(p.url));
      reply(intent.reply);
      break;

    case "media":
      try {
        const mediaCount = Number(p.count ?? 2);
        if (
          (p.action === "forward" || p.action === "back") &&
          mediaCount <= 60 // длинные перемотки стрелками через BiDi — десятки секунд wait'а
        ) {
          // 1) Firefox под нашим управлением: стрелки прямо во вкладку —
          // работает без фокуса окна (другое приложение может быть активным)
          try {
            const msg = await invoke<string>("browser_seek", {
              forward: p.action === "forward",
              seconds: mediaCount * 5, // count = шаги по 5 секунд
            });
            logChat("artus", msg, true, "seek:bidi");
            reply(msg);
            break;
          } catch {
            // NO_BIDI / NO_VIDEO / связи нет — пробуем окно браузера с видео
          }
          // 2) чужой браузер: клик по центру окна — окно на передний план И
          // фокус внутри iframe-плеера (без клика стрелки перехватывает
          // родительская страница). Клик переключает паузу — второй клик
          // после стрелок вернёт состояние воспроизведения. Не нашли браузер —
          // Rust возьмёт текущее foreground-окно (десктопный плеер).
          const CLICK_ARGS = {
            process: "firefox,chrome,msedge,yandex,opera,iptvplayer",
            title:
              "youtube|twitch|firefox|mozilla|chrome|edge|opera|yandex|player|iptv|кино|видео",
          };
          const clicked = await invoke<string>("video_click_focus", {
            ...CLICK_ARGS,
            doubleClick: false,
          })
            .then((info) => {
              logChat("artus", info, true, "seek:click");
              return true;
            })
            .catch((e) => {
              logChat("artus", `клик не удался: ${e}`, false, "seek:click-fail");
              return false;
            });
          // даже если клик не удался — SendKeys шлём: возможно, плеер и так
          // в фокусе. Метки в журнале покажут маршрут для диагностики
          const msg = await invoke<string>("media_key", { action: p.action, count: mediaCount });
          logChat("artus", msg, true, "seek:sendkeys");
          reply(msg, "", L("Выполняю", "Done"));
          if (clicked) {
            await invoke("video_click_focus", { ...CLICK_ARGS, doubleClick: false }).catch(() => {});
          }
          break;
        }
        const msg = await invoke<string>("media_key", { action: p.action, count: p.count ?? 1 });
        logChat("artus", msg, true, "seek:sendkeys");
        reply(msg);
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "search":
      typing(true);
      try {
        reply(await invoke<string>("web_search", { query: p.query }));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;

    case "weather": {
      if (p.open) {
        await openUrl("https://duckduckgo.com/?q=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0");
        reply(intent.reply);
        break;
      }
      const city = String(p.city || settings.city || "").trim();
      if (!city) {
        reply(L("Скажите «погода в Москве» или укажите город по умолчанию в настройках (⚙).", "Say «weather in Moscow» or set a default city in settings (⚙)."));
        break;
      }
      typing(true);
      try {
        interface WeatherInfo {
          name: string; country: string; description: string; temp: number; feels: number;
          wind: number; hum: number; tomorrow: boolean; tmin: number; tmax: number;
        }
        const w = await invoke<WeatherInfo>("get_weather", { city, tomorrow: Boolean(p.tomorrow) });
        const place = `${w.name}${w.country ? `, ${w.country}` : ""}`;
        const deg = plural(w.tomorrow ? w.tmax : w.temp, ["градус", "градуса", "градусов"]);
        const msg = w.tomorrow
          ? L(`Завтра в ${place}: ${w.description}, от ${Math.round(w.tmin)}° до ${Math.round(w.tmax)}°, ветер до ${Math.round(w.wind)} м/с.`, `Tomorrow in ${place}: ${w.description}, from ${Math.round(w.tmin)}° to ${Math.round(w.tmax)}°, wind up to ${Math.round(w.wind)} m/s.`)
          : L(`${place}: ${w.description}, ${Math.round(w.temp)}°C (ощущается как ${Math.round(w.feels)}°), ветер ${Math.round(w.wind)} м/с, влажность ${w.hum}%.`, `${place}: ${w.description}, ${Math.round(w.temp)}°C (feels like ${Math.round(w.feels)}°), wind ${Math.round(w.wind)} m/s, humidity ${w.hum}%.`);
        // для озвучки — словами, чтобы TTS не читал «°C» и «м/с»
        const spoken = w.tomorrow
          ? L(`Завтра в ${w.name}: ${w.description}, от ${numToRuGen(w.tmin)} до ${numToRuGen(w.tmax)} ${deg}, ветер до ${numToRuGen(w.wind)} ${plural(w.wind, ["метра", "метров", "метров"])} в секунду.`, `Tomorrow in ${w.name}: ${w.description}, from ${Math.round(w.tmin)} to ${Math.round(w.tmax)} degrees, wind up to ${Math.round(w.wind)} meters per second.`)
          : L(`${w.name}: ${w.description}, ${numToRu(w.temp)} ${deg}, ощущается как ${numToRu(w.feels)} ${plural(w.feels, ["градус", "градуса", "градусов"])}, ветер ${numToRu(w.wind)} ${plural(w.wind, ["метр", "метра", "метров"])} в секунду, влажность ${percents(w.hum)}.`, `${w.name}: ${w.description}, ${Math.round(w.temp)} degrees, feels like ${Math.round(w.feels)} degrees, wind ${Math.round(w.wind)} meters per second, humidity ${w.hum} percent.`);
        reply(msg, "ok", spoken);
      } catch (e) {
        reply(L(`Не смог узнать погоду: ${e}. Могу открыть сайт — скажите «открой погоду».`, `Couldn't get the weather: ${e}. I can open the website — say «open the weather».`), "error");
      } finally { typing(false); }
      break;
    }

    case "volume":
      try {
        reply(await invoke<string>("volume", { action: p.action }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "volumeSet":
      try {
        reply(await invoke<string>("volume_set", { level: Number(p.level) }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "volumeDelta":
      try {
        reply(await invoke<string>("volume_delta", { delta: Number(p.delta) }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "brightness":
      try {
        reply(await invoke<string>("brightness", { level: p.level }));
      } catch (e) {
        reply(L("Не удалось изменить яркость — возможно, это стационарный монитор.", "Couldn't change the brightness — this may be a stationary monitor."), "error");
      }
      break;

    case "screenshot":
      typing(true);
      try {
        const path = await invoke<string>("screenshot");
        reply(L(`Скриншот сохранён: ${path}`, `Screenshot saved: ${path}`));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;

    case "processes": {
      typing(true);
      try {
        const procs = await invoke<ProcInfo[]>("list_processes");
        const top = [...procs].sort((a, b) => b.mem_kb - a.mem_kb).slice(0, 10);
        const lines = top.map((pr) => `${pr.name.padEnd(30)} ${String(pr.pid).padEnd(8)} ${fmtBytes(pr.mem_kb)}`);
        addMsg("artus", L(`Топ-10 процессов по памяти:\n\n${lines.join("\n")}`, `Top-10 processes by memory:\n\n${lines.join("\n")}`), "ok");
        speak(L("Показал топ процессов по памяти", "Showed the top processes by memory"));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    case "kill":
      if (await askConfirm(intent.confirm ?? "")) {
        try {
          reply(await invoke<string>("kill_process", { target: p.target }));
        } catch (e) {
          reply(String(e), "error");
        }
      }
      break;

    case "power":
      if (p.action === "lock" || p.action === "abort") {
        try {
          reply(await invoke<string>("power_action", { action: p.action, confirmed: true }));
        } catch (e) {
          reply(String(e), "error");
        }
      } else if (await askConfirm(intent.confirm ?? "")) {
        try {
          reply(await invoke<string>("power_action", { action: p.action, confirmed: true }));
        } catch (e) {
          reply(String(e), "error");
        }
      }
      break;

    case "sysinfo": {
      typing(true);
      try {
        const s = await invoke<SysInfo>("system_info");
        const memUsed = s.mem_total_gb !== null && s.mem_free_gb !== null
          ? (s.mem_total_gb - s.mem_free_gb).toFixed(1) : "?";
        const lines = [
          L(`Компьютер: ${s.computer} (пользователь ${s.user})`, `Computer: ${s.computer} (user ${s.user})`),
          L(`CPU: ${s.cpu_load ?? "?"}% загрузка`, `CPU: ${s.cpu_load ?? "?"}% load`),
          L(`Память: ${memUsed} / ${s.mem_total_gb ?? "?"} ГБ занято`, `Memory: ${memUsed} / ${s.mem_total_gb ?? "?"} GB used`),
          s.battery_percent !== null
            ? L(`Батарея: ${s.battery_percent}%${s.battery_charging ? " (заряжается)" : ""}`, `Battery: ${s.battery_percent}%${s.battery_charging ? " (charging)" : ""}`)
            : L("Батарея: не обнаружена", "Battery: not detected"),
        ].join("\n");
        addMsg("artus", lines, "ok");
        speak(L(`Процессор загружен на ${s.cpu_load ?? 0} процентов`, `The processor is at ${s.cpu_load ?? 0} percent`));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    case "reminder":
      reply(addReminder(Number(p.at), String(p.text)));
      break;

    case "note":
      try {
        reply(await invoke<string>("append_note", { text: p.text }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "notes": {
      const notes = await invoke<string>("read_notes");
      if (notes.trim()) {
        addMsg("artus", notes.trim().split("\n").slice(-20).join("\n"));
      } else {
        reply(L("Заметок пока нет. Скажите «запиши …».", "No notes yet. Say «write down …»."));
      }
      break;
    }

    case "findFile": {
      typing(true);
      try {
        const files = await invoke<FoundFile[]>("find_files", { name: p.name, dir: p.dir, maxDepth: 4 });
        if (files.length === 0) {
          reply(L("Ничего не нашёл.", "Nothing found."));
        } else {
          const lines = files.map((f) => `${f.path}  (${fmtBytes(f.size_kb)})`);
          addMsg("artus", L(`Нашёл ${files.length}:\n\n${lines.join("\n")}`, `Found ${files.length}:\n\n${lines.join("\n")}`));
          speak(L(`Нашёл ${files.length} файлов`, `Found ${files.length} files`));
        }
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    case "delete":
      if (await askConfirm(intent.confirm ?? "")) {
        try {
          reply(await invoke<string>("delete_path", { path: p.path, confirmed: true }));
        } catch (e) {
          reply(String(e), "error");
        }
      }
      break;

    case "openPath":
      try {
        reply(await invoke<string>("open_path", { path: p.path }));
      } catch (e) {
        reply(L(`Не удалось открыть: ${e}`, `Couldn't open: ${e}`), "error");
      }
      break;

    case "listDir": {
      typing(true);
      try {
        const items = await invoke<FoundFile[]>("list_dir", { path: p.path });
        const lines = items.slice(0, 40).map((f) => `${f.path.split(/[\\/]/).pop()}${f.size_kb ? ` (${fmtBytes(f.size_kb)})` : L(" (папка)", " (folder)")}`);
        addMsg("artus", L(`Содержимое ${p.path}:\n\n${lines.join("\n")}`, `Contents of ${p.path}:\n\n${lines.join("\n")}`));
        speak(L(`В папке ${items.length} элементов`, `${items.length} items in the folder`));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    // ── Телефон ──
    case "phoneStatus": {
      typing(true);
      try {
        const st = await invoke<PhoneStatus>("phone_status", { serial: serial() });
        if (!st.connected) {
          reply(L("Телефон не найден. Подключите по USB и разрешите отладку, или проверьте adb devices.", "Phone not found. Connect it via USB and enable debugging, or check adb devices."));
        } else {
          const batt = st.battery_level !== null ? L(`, батарея ${st.battery_level}%${st.charging ? " (заряжается)" : ""}`, `, battery ${st.battery_level}%${st.charging ? " (charging)" : ""}`) : "";
          const battSpoken = st.battery_level !== null
            ? L(`, батарея ${percents(st.battery_level)}${st.charging ? ", заряжается" : ""}`, `, battery ${st.battery_level} percent${st.charging ? ", charging" : ""}`)
            : "";
          reply(L(`Телефон на связи: ${st.model || st.serial}${batt}`, `Phone connected: ${st.model || st.serial}${batt}`), "", L(`Телефон на связи: ${st.model || st.serial}${battSpoken}.`, `Phone connected: ${st.model || st.serial}${battSpoken}.`));
        }
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    case "phoneCall":
      if (await askConfirm(intent.confirm ?? "")) {
        try {
          reply(await invoke<string>("phone_call", { number: p.number, serial: serial() }));
        } catch (e) {
          reply(String(e), "error");
        }
      }
      break;

    case "phoneSms":
      try {
        reply(await invoke<string>("phone_sms", { number: p.number, text: p.text, serial: serial() }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "phoneOpenApp":
      typing(true);
      try {
        reply(await invoke<string>("phone_open_app", { package: p.package, serial: serial() }));
      } catch (e) {
        // Пытаемся угадать пакет по имени
        try {
          const pkgs = await invoke<string[]>("phone_list_packages", { filter: p.package, serial: serial() });
          if (pkgs.length > 0) {
            reply(await invoke<string>("phone_open_app", { package: pkgs[0], serial: serial() }));
          } else {
            reply(L(`Приложение «${p.package}» на телефоне не найдено.`, `App «${p.package}» not found on the phone.`), "error");
          }
        } catch (e2) {
          reply(String(e2) || String(e), "error");
        }
      } finally { typing(false); }
      break;

    case "phoneScreen":
      try {
        reply(await invoke<string>("phone_screen", { on: p.on, serial: serial() }));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "phoneShot":
      typing(true);
      try {
        const data = await invoke<string>("phone_screenshot", { serial: serial() });
        if (data.startsWith("data:")) {
          addImage(data);
        } else {
          reply(L(`Скриншот сохранён: ${data}`, `Screenshot saved: ${data}`));
        }
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;

    case "phonePkgs": {
      typing(true);
      try {
        const pkgs = await invoke<string[]>("phone_list_packages", { filter: p.filter, serial: serial() });
        addMsg("artus", pkgs.length ? L(`Приложения:\n\n${pkgs.join("\n")}`, `Apps:\n\n${pkgs.join("\n")}`) : L("Ничего не найдено.", "Nothing found."));
        speak(L(`Найдено ${pkgs.length} приложений`, `Found ${pkgs.length} apps`));
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;
    }

    // ── Буфер, лог ──
    case "clipboardWrite":
      try {
        await invoke("clipboard_write", { text: p.text });
        reply(intent.reply);
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "clipboardRead":
      try {
        const text = await invoke<string>("clipboard_read");
        reply(text ? L(`В буфере: ${text}`, `In the clipboard: ${text}`) : L("Буфер пуст.", "The clipboard is empty."));
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "log": {
      const entries = await invoke<LogEntry[]>("get_log", { limit: 50 });
      if (entries.length === 0) {
        reply(L("Журнал пуст.", "The log is empty."));
      } else {
        const lines = entries.map((e) => {
          const who = e.kind === "user" ? L("Вы", "You") : L("АРТУС", "ARTUS");
          const mark = e.ok ? "✓" : "✗";
          const det = e.detail ? `  [${e.detail}]` : "";
          return `${e.ts}  ${mark} ${who}: ${e.text}${det}`;
        });
        addMsg("artus", L(`Журнал (${entries.length}, свежие сверху):\n\n${lines.join("\n")}`, `Log (${entries.length}, newest first):\n\n${lines.join("\n")}`));
        speak(L(`В журнале ${entries.length} записей`, `${entries.length} entries in the log`));
      }
      break;
    }

    case "rescanApps":
      typing(true);
      try {
        const apps = await invoke<unknown[]>("scan_apps");
        appsOffset = 0;
        reply(L(`Пересканировал: ${apps.length} программ в индексе.`, `Rescanned: ${apps.length} programs in the index.`), "ok");
      } catch (e) {
        handleAppsError(e);
      } finally { typing(false); }
      break;

    case "clear":
      chat.innerHTML = "";
      // прогресс подготовки указывал на отвязанный узел: сбрасываем,
      // иначе скачивание модели после «очисти чат» шло «в никуда»
      llmProgressEl = null;
      break;

    case "exit":
      // закрываем окно; при выходе Rust гасит llama-server, whisper и Silero
      reply(L("До свидания.", "Goodbye."), "ok");
      setTimeout(() => {
        getCurrentWindow()
          .close()
          .catch((e) => reply(L(`Не смог закрыться: ${e}`, `Couldn't close: ${e}`), "error"));
      }, 1500);
      break;

    case "forget":
      forgetConversation();
      reply(intent.reply, "ok");
      break;

    case "like":
      if (lastInteraction?.phrase) {
        void memoryAdd({
          phrase: lastInteraction.phrase,
          kind: lastInteraction.intent?.kind ?? "chat",
          params: lastInteraction.intent?.params ?? {},
          reply: lastInteraction.reply,
          mark: "like",
          ts: Date.now(),
        }).catch(() => {});
        reply(L("Спасибо — запомнил, в следующий раз сделаю без раздумий.", "Thanks — remembered, next time I'll do it without hesitation."), "ok");
      } else {
        reply(L("Нечего запоминать — оцените ответ кнопкой 👍 под сообщением.", "Nothing to remember — rate the reply with the 👍 button under the message."));
      }
      break;

    case "dislike":
      if (lastInteraction?.phrase) {
        void memoryAdd({
          phrase: lastInteraction.phrase,
          kind: lastInteraction.intent?.kind ?? "chat",
          params: lastInteraction.intent?.params ?? {},
          reply: lastInteraction.reply,
          mark: "dislike",
          ts: Date.now(),
        }).catch(() => {});
        reply(L("Отметил как ошибку. Напишите, как было надо правильно — и поставьте 👍 под новым ответом.", "Marked as an error. Write how it should have been done — and give 👍 to the new answer."), "", L("Отметил как ошибку", "Marked as an error"));
      } else {
        reply(L("Нечего оценивать — предыдущей команды не было.", "Nothing to rate — there was no previous command."));
      }
      break;

    default:
      reply(intent.reply);
  }
}

// ── Обработка ввода ────────────────────────────────────
const ORDINALS: Record<string, number> = {
  "1": 0, "2": 1, "3": 2, "4": 3, "5": 4,
  "один": 0, "одну": 0, "одна": 0, // приёмка 16.11: «один» не выбирал пункт
  "первый": 0, "первую": 0, "первое": 0,
  "второй": 1, "вторую": 1, "второе": 1,
  "третий": 2, "третью": 2, "третье": 2,
  "четвертый": 3, "четвёртый": 3, "четвертую": 3,
  "пятый": 4, "пятую": 4, "пятое": 4,
};

async function launchOption(idx: number): Promise<void> {
  const opts = pendingOptions;
  pendingOptions = null;
  window.clearTimeout(pendingOptionsTimer);
  void invoke("picker_close").catch(() => {}); // окно выбора закрывается в любом случае
  if (!opts || idx < 0 || idx >= opts.length) return;
  const opt = opts[idx];
  typing(true);
  try {
    await opt.run();
    logChat("artus", L(`выбор ${idx + 1} из вариантов`, `choice ${idx + 1} of the options`), true, opt.label);
  } catch (e) {
    reply(String(e), "error");
  } finally { typing(false); }
}

/** Пользователь отвечает на список вариантов: номер, порядковое слово или название. */
async function handleOptionSelection(text: string): Promise<boolean> {
  if (!pendingOptions) return false;
  const lower = text.toLowerCase().replace(/[!.,?]+$/, "");

  const ordinal = lower.match(/^(\d|[а-яё]+(?:-?й|-?ю|-?е)?)$/);
  if (ordinal && ORDINALS[ordinal[1]] !== undefined) {
    await launchOption(ORDINALS[ordinal[1]]);
    return true;
  }
  // название совпало с одним из вариантов
  const chosen = pendingOptions.findIndex(
    (o) => o.label.toLowerCase() === lower || o.label.toLowerCase().includes(lower),
  );
  if (chosen >= 0 && lower.length >= 3) {
    await launchOption(chosen);
    return true;
  }
  // не выбрал — сбрасываем контекст и обрабатываем как обычную команду
  pendingOptions = null;
  return false;
}

// Клик или цифра в окне выбора: выбор приходит событием picker-choice
// (см. picker.ts). Слушает ТОЛЬКО главное окно — оно хранит pendingOptions
// и исполняет выбранный интент; launchOption сама закроет окно выбора.
if (!IS_SETTINGS) {
  void listen<{ index: number }>("picker-choice", (e) => {
    void launchOption(e.payload.index);
  });
}

async function handleUserText(text: string): Promise<void> {
  text = text.trim();
  if (!text) return;
  addMsg("user", text);
  logChat("user", text, true);
  lastInteraction = null;
  lastInteractionForButtons = null;

  const lower = text.toLowerCase();
  // «запусти/запускай/исправляй» как «да» — только при активном вопросе
  // (этап 39: предложение устранить ошибки диска после скана)
  if (/^(да|да, подтвержд[а-яё]*|подтверждаю|давай|ну давай|ок|ага|запусти|запускай|исправляй|yes|sure|do it|go ahead)$/.test(lower) && pending) {
    resolveConfirm(true);
    return;
  }
  if (/^(нет|отмена|отмени|не надо|не нужно|стоп|no|cancel|stop)$/.test(lower) && pending) {
    resolveConfirm(false);
    return;
  }
  if (await handleOptionSelection(text)) {
    return;
  }

  // Матчеры модулей — ДО системных регулярок: пользовательские триггеры
  // («работа», «диктуй») главнее однословных захватов ядра.
  let intent = skills.skillMatch(text) ?? parse(text) ?? { kind: "unknown", params: {}, reply: "" };
  if (intent.kind === "unknown") {
    // возможно, фразу набрали не в той раскладке — пробуем ещё раз
    const fixed = fixLayout(text);
    if (fixed) {
      const retry = skills.skillMatch(fixed) ?? parse(fixed) ?? { kind: "unknown", params: {}, reply: "" };
      if (retry.kind !== "unknown") {
        intent = retry;
        addMsg("artus", L(`Понял как: «${fixed}»`, `Understood as: «${fixed}»`), "progress");
      }
    }
  }
  let final = intent;
  // Память выученного: точное/нечёткое совпадение — исполняем без модели
  if (final.kind === "unknown") {
    const hit = await memoryLookup(text).catch(() => null);
    if (hit) {
      final = { kind: hit.kind as Intent["kind"], params: hit.params ?? {}, reply: "" };
      addMsg("artus", L("Уже выучено — делаю как вы показали 👍", "Already learned — doing it as you showed 👍"), "progress");
    }
  }
  // Умный режим: нераспознанное уходит в локальную LLM
  if (final.kind === "unknown" && settings.llmMode === "on") {
    typing(true);
    try {
      await ensureLlmReady(settings.llmModel, settings.llmEngine, llmProgress);
      final = await askLlm(text);
    } catch (e) {
      llmProgressDone();
      reply(String(e), "error");
      return;
    } finally {
      typing(false);
    }
    llmProgressDone();
  }

  // В историю диалога LLM пишем только разговорные фразы: команды («громче»,
  // «да», «следующий») захламляли контекст — 12 последних сообщений могли
  // целиком состоять из служебного шума.
  if (final.kind === "chat" || final.kind === "unknown") rememberPhrase(text);

  typing(true);
  try {
    // снимок для кнопок 👍/👎 под ответами этого хода
    lastInteractionForButtons = { phrase: text, intent: final.kind === "chat" ? null : final };
    await execute(final);
    if (final.kind === "unknown") setState("error", 2600);
    lastInteraction = { phrase: text, intent: final.kind === "chat" ? null : final, reply: lastArtus };
    rememberReply(lastArtus); // контекст диалога для LLM
  } catch (e) {
    // без catch ошибки незащищённых кейсов (openUrl, заметки, журнал) не доходит до пользователя
    reply(String(e), "error");
  } finally {
    typing(false);
  }
}

/**
 * Сериализация обработки фраз: команды приходят с разных входов (wake word,
 * Enter, кнопка, чипы, диктовка), и параллельные handleUserText затирали бы
 * контекст друг друга (lastArtus, pendingOptions, история LLM). Очередь
 * гарантирует: следующая фраза обрабатывается после завершения предыдущей.
 */
let userTaskQueue: Promise<void> = Promise.resolve();
function handleUserTextQueued(text: string): void {
  userTaskQueue = userTaskQueue
    .then(() => handleUserText(text))
    .catch((e) => reportJsError("handleUserText", e));
}

// ── Микрофон ───────────────────────────────────────────
// Два режима: с настроенным Whisper-API пишем MediaRecorder (stt.ts),
// без него — офлайн-движок Vosk прямо в приложении (работает из коробки).
async function micStart(): Promise<void> {
  if ($("btnMic").classList.contains("recording")) return;
  $("btnMic").classList.add("recording");
  setState("listening");
  setStatus(settings.sttUrl
    ? L("слушаю…", "listening…")
    : L("слушаю… (офлайн, нажмите ещё раз, чтобы отправить)", "listening… (offline, press again to send)"));
  if (settings.sttUrl) {
    try {
      await mic.start(settings.micDevice || undefined);
    } catch {
      $("btnMic").classList.remove("recording");
      setState("idle");
      reply(L("Нет доступа к микрофону. Проверьте, что он включён, и выберите устройство в настройках (⚙).", "No microphone access. Check that it's enabled and choose the device in settings (⚙)."), "error");
    }
  } else {
    try {
      await invoke("stt_press_start", {
        device: settings.micDevice || null,
        model: settings.sttModel,
        gpu: settings.sttGpu,
      });
    } catch (e) {
      $("btnMic").classList.remove("recording");
      setState("idle");
      reply(L(`Локальное распознавание не запустилось: ${e}`, `Local recognition failed to start: ${e}`), "error");
    }
  }
}

async function micStop(): Promise<void> {
  if (!$("btnMic").classList.contains("recording")) return;
  $("btnMic").classList.remove("recording");
  setStatus(L("распознаю речь…", "recognizing speech…"));
  setState("thinking");
  if (settings.sttUrl) {
    try {
      const text = await mic.stop();
      if (text) {
        handleUserTextQueued(text);
      } else {
        setState("idle");
        setStatus(L("готов", "ready"));
        reply(L("Не расслышал. Попробуйте ещё раз.", "I didn't catch that. Try again."));
      }
    } catch (e) {
      setState("error", 2600);
      setStatus(L("готов", "ready"));
      reply(L(`Ошибка распознавания: ${e}`, `Recognition error: ${e}`), "error");
    }
  } else {
    try {
      const text = await invoke<string>("stt_press_stop");
      if (text) {
        handleUserTextQueued(text);
      } else {
        setState("idle");
        setStatus(L("готов", "ready"));
        reply(L("Не расслышал. Зажмите 🎙 и говорите чуть дольше.", "I didn't catch that. Hold 🎙 and speak a bit longer."), "error");
      }
    } catch (e) {
      setState("error", 2600);
      setStatus(L("готов", "ready"));
      reply(L(`Ошибка распознавания: ${e}`, `Recognition error: ${e}`), "error");
    }
  }
}

// ── Привязка событий ───────────────────────────────────
$("btnSend").addEventListener("click", () => {
  const v = input.value;
  input.value = "";
  handleUserTextQueued(v);
  input.focus();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const v = input.value;
    input.value = "";
    handleUserTextQueued(v);
  }
});
// ВАЖНО: никакой остановки речи при фокусе/кликах — АРТУС должен договаривать

const btnMic = $("btnMic");
// Короткий клик — вкл/выкл записи, удержание ≥400 мс — остановка по отпусканию.
let micPressStart = 0;
btnMic.addEventListener("pointerdown", () => {
  if (btnMic.classList.contains("recording")) {
    void micStop();
    return;
  }
  micPressStart = Date.now();
  void micStart();
});
btnMic.addEventListener("pointerup", () => {
  if (Date.now() - micPressStart >= 400) void micStop();
});
btnMic.addEventListener("pointerleave", () => {
  if (btnMic.classList.contains("recording") && Date.now() - micPressStart >= 400) void micStop();
});

$("btnTts").addEventListener("click", (e) => {
  // кнопка 🔊 циклично переключает режим озвучки.
  // Мутируем СВЕЖЕЕ состояние из localStorage: устаревший снимок `settings`
  // затирал бы изменения, сделанные другими окнами/скиллами (как в setSave)
  const fresh = loadSettings();
  fresh.ttsMode = fresh.ttsMode === "piper" ? "edge" : fresh.ttsMode === "edge" ? "off" : "piper";
  saveSettings(fresh);
  settings = fresh;
  const btn = e.currentTarget as HTMLElement;
  btn.classList.toggle("active", fresh.ttsMode !== "off");
  btn.title = L(`Озвучка: ${fresh.ttsMode === "piper" ? "локальная" : fresh.ttsMode === "edge" ? "Джарвис (онлайн)" : "выключена"}`, `Voice: ${fresh.ttsMode === "piper" ? "local" : fresh.ttsMode === "edge" ? "Jarvis (online)" : "off"}`);
  if (fresh.ttsMode === "off") stopSpeaking();
});

/** ── Глобальные хоткеи (единый реестр: src-tauri/src/hotkeys.rs) ────────── */

/** id поля ⚙ → поле настроек. Порядок = порядку полей в форме. */
const HOTKEY_FIELDS: [string, keyof Settings][] = [
  ["setHkWindow", "hotkeyWindow"],
  ["setHkMute", "hotkeyMute"],
  ["setHkDictation", "hotkeyDictation"],
  ["setHkSettings", "hotkeySettings"],
  ["setHkChat", "hotkeyChat"],
];

/** Красивый показ сочетания: "ctrl+alt+s" → "Ctrl+Alt+S". */
function hkPretty(combo: string): string {
  return combo
    .split("+")
    .map((p) => (p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join("+");
}

/** Заполнить поля ⚙ значениями настроек. */
function fillHotkeyForm(s: Settings): void {
  for (const [id, key] of HOTKEY_FIELDS) {
    const el = $<HTMLInputElement>(id);
    el.value = s[key] ? hkPretty(s[key] as string) : "";
    el.placeholder = L("клавиша, сочетание или кнопка мыши", "a key, a combination, or a mouse button");
  }
}

/** Keydown-капчер: превращает событие в combo-строку формата Rust-плагина.
 *  Enter на пустом поле = выключить хоткей, Escape = вернуть прежнее. */
function hkComboFromEvent(e: KeyboardEvent): string | null {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  if (e.metaKey) parts.push("super");
  const code = e.code;
  let key = "";
  if (code.startsWith("Key")) key = code.slice(3).toLowerCase();
  else if (code.startsWith("Digit")) key = code.slice(5);
  else if (code.startsWith("Numpad")) key = code.slice(6).toLowerCase();
  else if (/^(F\d{1,2})$/.test(code)) key = code.toLowerCase();
  else return null; // модификаторы и прочее не считаем сочетанием
  parts.push(key);
  return parts.join("+");
}

/** Кнопка мыши → каноническое имя комбо (как их даёт WH_MOUSE_LL в Rust). */
const MOUSE_BUTTON_NAMES: Record<number, string> = {
  1: "mouse3", // средняя кнопка (колесо-клик)
  3: "mouse4", // боковая «назад» (XButton1)
  4: "mouse5", // боковая «вперёд» (XButton2)
};

/** Подключить капчер к полям ⚙: клавиши, сочетания и кнопки мыши. */
function wireHotkeyCapture(): void {
  for (const [id] of HOTKEY_FIELDS) {
    const el = $<HTMLInputElement>(id);
    el.addEventListener("keydown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        el.value = el.dataset.prev ?? "";
        el.blur();
        return;
      }
      if (e.key === "Enter" && !el.value) {
        // явное выключение хоткея: Enter на пустом поле
        el.dataset.off = "1";
        el.blur();
        return;
      }
      const combo = hkComboFromEvent(e);
      if (combo) el.value = hkPretty(combo);
      // сочетание могло быть «съедено» глобальным хуком (нашим или чужим) —
      // сюда ключ не дошёл; поле осталось пустым, blur вернёт прежнее
    });
    // кнопки мыши: mousedown приходит ДО focus — новое значение ставим здесь
    // и помечаем keep, чтобы последовавший focus его не стёр
    el.addEventListener("mousedown", (e) => {
      const name = MOUSE_BUTTON_NAMES[e.button];
      if (!name) return; // левая/правая кнопки — обычная работа с полем
      e.preventDefault();
      e.stopPropagation();
      const parts: string[] = [];
      if (e.ctrlKey) parts.push("ctrl");
      if (e.altKey) parts.push("alt");
      if (e.shiftKey) parts.push("shift");
      parts.push(name);
      if (document.activeElement !== el) el.dataset.prev = el.value;
      el.value = hkPretty(parts.join("+"));
      el.dataset.keep = "1";
    });
    // средняя кнопка открывает автоскролл, боковые листают историю — глушим
    el.addEventListener("auxclick", (e) => {
      if (MOUSE_BUTTON_NAMES[e.button]) e.preventDefault();
    });
    el.addEventListener("focus", () => {
      if (el.dataset.keep === "1") {
        delete el.dataset.keep; // значение уже поставил mousedown — не стираем
      } else {
        el.dataset.prev = el.value;
        el.value = "";
      }
      // наши хоткеи на время ввода приостанавливаем: иначе собственный
      // глобальный хук перехватывает нажатие раньше поля
      void invoke("hotkeys_suspend").catch(() => {});
    });
    el.addEventListener("blur", () => {
      // пустое поле после «съеденного» нажатия НЕ означает «выключить»:
      // возвращаем прежнее значение; выключение — только явный Enter
      if (el.dataset.off === "1") {
        delete el.dataset.off;
      } else if (!el.value) {
        el.value = el.dataset.prev ?? "";
      }
      void invoke("hotkeys_resume").catch(() => {});
    });
  }
}
wireHotkeyCapture();

/** Прочитать значения полей ⚙ → combo-строки для Rust. */
function hotkeysFromForm(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, key] of HOTKEY_FIELDS) {
    const raw = $<HTMLInputElement>(id).value.trim();
    out[key] = raw ? hkComboFromPretty(raw) : "";
  }
  return out;
}

/** "Ctrl+Alt+S" → "ctrl+alt+s" (капчер пишет красивый вид). */
function hkComboFromPretty(pretty: string): string {
  return pretty.split("+").map((p) => p.trim().toLowerCase()).join("+");
}

/** combo-строки из НАСТРОЕК (не из формы: при boot форма ⚙ ещё пуста).
 *  Ключи — id реестра hotkeys.rs (window/mute/dictation/settings/chat),
 *  НЕ имена полей настроек: реестр матчит по id. */
function hotkeysFromSettings(s: Settings): Record<string, string> {
  return {
    window: s.hotkeyWindow,
    mute: s.hotkeyMute,
    dictation: s.hotkeyDictation,
    settings: s.hotkeySettings,
    chat: s.hotkeyChat,
  };
}

/** Зарегистрировать хоткеи на Rust-стороне; ошибки занятых сочетаний — в чат. */
async function registerHotkeys(): Promise<void> {
  try {
    const results = await invoke<[string, string][]>("hotkeys_register", {
      combos: hotkeysFromSettings(loadSettings()),
    });
    for (const [id, err] of results) {
      if (err) reply(L(`Хоткей «${hkLabel(id)}»: ${err}`, `Hotkey «${hkLabel(id)}»: ${err}`), "error");
    }
  } catch (e) {
    reply(L(`Хоткеи не перерегистрировались: ${e}`, `Hotkeys failed to re-register: ${e}`), "error");
  }
}

/** Человеческое имя хоткея по id реестра (для сообщений). */
function hkLabel(id: string): string {
  return (
    {
      window: L("окно", "window"),
      mute: L("мьют", "mute"),
      dictation: L("диктовка", "dictation"),
      settings: L("настройки", "settings"),
      chat: L("чат", "chat"),
    } as Record<string, string>
  )[id] ?? id;
}

/** Заполнить форму настроек текущими значениями. */
function fillSettingsForm(): void {
  $<HTMLInputElement>("setSttUrl").value = settings.sttUrl;
  $<HTMLInputElement>("setSttKey").value = getSecret("sttKey"); // ключ — из DPAPI-хранилища
  $<HTMLInputElement>("setSerial").value = settings.phoneSerial;
  $<HTMLInputElement>("setCity").value = settings.city;
  $<HTMLSelectElement>("setTtsMode").value = settings.ttsMode;
  $<HTMLInputElement>("setWake").checked = settings.wakeMode;
  $<HTMLInputElement>("setBargeIn").checked = settings.bargeIn;
  $<HTMLInputElement>("setSttVad").checked = settings.sttVad;
  $<HTMLSelectElement>("setSttEngine").value = settings.sttEngine;
  $<HTMLInputElement>("setNightWhisper").checked = settings.nightWhisper;
  $<HTMLInputElement>("setNotifsSpeak").checked = settings.notifsSpeak;
  $<HTMLInputElement>("setMusicDir").value = settings.musicDir;
  $<HTMLInputElement>("setHaUrl").value = settings.haUrl;
  $<HTMLInputElement>("setHaToken").value = getSecret("haToken"); // токен — из DPAPI-хранилища
  $<HTMLInputElement>("setMailHost").value = settings.mailHost;
  $<HTMLInputElement>("setMailPort").value = String(settings.mailPort || 993);
  $<HTMLInputElement>("setMailUser").value = settings.mailUser;
  $<HTMLInputElement>("setMailPass").value = getSecret("mailPass"); // пароль — из DPAPI-хранилища
  $<HTMLInputElement>("setStreamsTwitch").value = settings.streamsTwitch;
  $<HTMLInputElement>("setStreamsYoutube").value = settings.streamsYoutube;
  fillHotkeyForm(settings);
  $<HTMLInputElement>("setTwitchClientId").value = getSecret("twitchClientId");
  $<HTMLInputElement>("setTwitchSecret").value = getSecret("twitchSecret");
  $<HTMLSelectElement>("setSpeechRate").value = String(settings.speechRate);
  // точная громкость — ползунки 0–100% (обычная и шёпот)
  const vol = Math.round(settings.speechVolume * 100);
  $<HTMLInputElement>("setSpeechVolume").value = String(vol);
  $("setSpeechVolumeVal").textContent = `${vol}%`;
  const wv = Math.round((settings.whisperVolume ?? 0.2) * 100);
  $<HTMLInputElement>("setWhisperVolume").value = String(wv);
  $("setWhisperVolumeVal").textContent = `${wv}%`;
  $<HTMLSelectElement>("setUiLang").value = settings.uiLang;
  void fillMicDevices();
  $<HTMLSelectElement>("setSttModel").value = settings.sttModel;
  $<HTMLInputElement>("setSttGpu").checked = settings.sttGpu;
  $<HTMLSelectElement>("setSileroVoice").value = settings.sileroVoice;
  $<HTMLSelectElement>("setLlmMode").value = settings.llmMode;
  $<HTMLSelectElement>("setLlmEngine").value = settings.llmEngine;
  $<HTMLSelectElement>("setLlmModel").value = settings.llmModel;
  void fillPiperVoices();
  void fillLlmModels();
  void invoke<boolean | null>("get_apps_permission").then((allowed) => {
    $<HTMLInputElement>("setScan").checked = allowed === true;
  });
  renderSkillSettings();
  void refreshWifiDevices();
  void renderFacts();
  renderCommands();
  void renderRemote();
  void renderDocs();
  void skills.listTomlSkills().then((files) => {
    const ok = files.filter((f) => !f.error && !f.disabled).length;
    const bad = files.filter((f) => f.error).length;
    $("skillsStatus").textContent = files.length
      ? L(`Файлов навыков: ${files.length} (рабочих ${ok}${bad ? `, с ошибками ${bad}` : ""}).`, `Skill files: ${files.length} (working ${ok}${bad ? `, with errors ${bad}` : ""}).`)
      : L("Навыков нет — создайте пример.", "No skills yet — create the sample.");
  });
}

// Настройки открываются отдельным окном («открой свои настройки» или ⚙)
$("btnSettings").addEventListener("click", () => {
  void invoke("open_settings").catch(() => {});
});

// живые подписи ползунков громкости (точная настройка 0–100%)
$<HTMLInputElement>("setSpeechVolume").addEventListener("input", () => {
  $("setSpeechVolumeVal").textContent = `${$<HTMLInputElement>("setSpeechVolume").value}%`;
});
$<HTMLInputElement>("setWhisperVolume").addEventListener("input", () => {
  $("setWhisperVolumeVal").textContent = `${$<HTMLInputElement>("setWhisperVolume").value}%`;
});

// ручной выбор языка интерфейса: применяется сразу, рассылается всем окнам
$<HTMLSelectElement>("setUiLang").addEventListener("change", (e) => {
  const lang = (e.currentTarget as HTMLSelectElement).value === "en" ? "en" : "ru";
  if (loadSettings().uiLang === lang) return;
  const fresh = loadSettings();
  fresh.uiLang = lang;
  saveSettings(fresh);
  resetLangCache();
  syncBackendLang();
  applyStaticI18n();
  void import("@tauri-apps/api/event").then(({ emit }) => emit("ui-lang"));
});

// ── Аккордеон настроек: открыта одна группа; выбор запоминается ─────────────
const SET_OPEN_KEY = "artus.settings.open";
const setGroups = document.querySelectorAll<HTMLDetailsElement>("#settingsBody details.setGroup");
setGroups.forEach((d) => {
  d.addEventListener("toggle", () => {
    if (!d.open) return;
    setGroups.forEach((o) => {
      if (o !== d) o.open = false;
    });
    try { localStorage.setItem(SET_OPEN_KEY, d.dataset.group ?? ""); } catch { /* ignore */ }
  });
});
// последняя открытая группа раскрывается при следующем запуске
try {
  const saved = localStorage.getItem(SET_OPEN_KEY);
  const savedEl = saved ? [...setGroups].find((g) => g.dataset.group === saved) : null;
  if (savedEl) savedEl.open = true;
} catch { /* ignore */ }

// В окне настроек панель видна сразу и заполнена текущими значениями;
// в окне справки — только её панель
if (IS_SETTINGS) {
  if (IS_HELP) {
    // этап 33: содержимое окна «справка» — из help.ts, на языке интерфейса
    $<HTMLElement>("helpPanel").innerHTML = helpHtml();
    $<HTMLElement>("helpPanel").classList.remove("hidden");
  } else {
    settingsPanel.classList.remove("hidden");
    // форма ждёт кэш секретов: initSecrets асинхронен, поля ключей заполняются
    // из DPAPI-хранилища после его загрузки
    void initSecrets().then(() => fillSettingsForm());
  }
}

const VOICE_LABELS: Record<string, string> = {
  "ru_RU-denis-medium": L("Денис (мужской)", "Denis (male)"),
  "ru_RU-dmitri-medium": L("Дмитрий (мужской)", "Dmitri (male)"),
  "ru_RU-irina-medium": L("Ирина (женский)", "Irina (female)"),
  "ru_RU-ruslan-medium": L("Руслан (мужской)", "Ruslan (male)"),
  "en_US-ryan-medium": L("Ryan — English (мужской)", "Ryan — English (male)"),
};

/** Голоса, показываемые в списке всегда (при отсутствии скачаются). */
const KNOWN_PIPER_VOICES = [
  "ru_RU-denis-medium.onnx",
  "ru_RU-dmitri-medium.onnx",
  "ru_RU-irina-medium.onnx",
  "ru_RU-ruslan-medium.onnx",
  "en_US-ryan-medium.onnx",
];

/** Заполнить список голосов Piper: установленные + известные (со пометкой). */
function fillPiperVoices(): Promise<void> {
  return invoke<string[]>("piper_voices")
    .then((installed) => {
      const sel = $<HTMLSelectElement>("setPiperVoice");
      const current = settings.piperVoice;
      const all = [...new Set([...installed, ...KNOWN_PIPER_VOICES])].sort();
      sel.innerHTML = "";
      if (!all.length) {
        sel.innerHTML = `<option value="">${L("голоса не установлены", "no voices installed")}</option>`;
        return;
      }
      for (const v of all) {
        const opt = document.createElement("option");
        opt.value = v;
        const base = v.replace(/\.onnx$/i, "");
        const missing = !installed.includes(v);
        opt.textContent = (VOICE_LABELS[base] ?? base) + (missing ? L(" — скачается при сохранении", " — will download on save") : "");
        sel.appendChild(opt);
      }
      // выбранный голос мог быть удалён из папки — тогда не подставляем мёртвое значение
      sel.value = installed.includes(current) || KNOWN_PIPER_VOICES.includes(current) ? current : installed[0];
    })
    .catch(() => {
      // Piper не установлен — пустой список не критичен
    });
}
// «Закрыть» в окне настроек закрывает само окно; в главном окне панель
// больше не открывается — настройки всегда в отдельном окне
$("setClose").addEventListener("click", () => {
  if (IS_SETTINGS) {
    void getCurrentWindow().close();
  } else {
    settingsPanel.classList.add("hidden");
  }
});
// «Закрыть» в окне справки
$("helpClose").addEventListener("click", () => {
  if (IS_HELP) void getCurrentWindow().close();
});

// ── Пользовательские модели (любые .gguf из папки моделей) ──

function friendlyModelName(file: string): string {
  return file
    .replace(/\.gguf$/i, "")
    .replace(/[_.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Дописать в селектор моделей пользовательские .gguf из папки моделей. */
async function fillLlmModels(): Promise<void> {
  const sel = $<HTMLSelectElement>("setLlmModel");
  const custom = await invoke<{ file: string; id: string; builtin: boolean; size_mb: number }[]>(
    "llm_list_custom",
  ).catch(() => []);
  sel.querySelectorAll("option[data-custom]").forEach((o) => o.remove());
  // встроенные модели пропускаем — их варианты уже в списке фиксированно
  for (const m of custom.filter((c) => !c.builtin)) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.dataset.custom = "1";
    opt.textContent = L(`${friendlyModelName(m.file)} — своя, ${m.size_mb} МБ`, `${friendlyModelName(m.file)} — custom, ${m.size_mb} MB`);
    sel.appendChild(opt);
  }
  // выбранная модель могла быть пользовательской — восстановим выбор
  if ([...sel.options].some((o) => o.value === settings.llmModel)) {
    sel.value = settings.llmModel;
  }
}
$("setLlmModelsOpen").addEventListener("click", () => void invoke("llm_open_dir").catch(() => {}));
$("setLlmModelsReload").addEventListener("click", () => {
  void fillLlmModels().then(() => {
    const sel = $<HTMLSelectElement>("setLlmModel");
    const customCount = sel.querySelectorAll("option[data-custom]").length;
    reply(
      customCount
        ? L(`Нашёл ${customCount} сво${customCount === 1 ? "ю модель" : "и модели"} — в списке выбора.`, customCount === 1 ? `Found ${customCount} custom model — it's in the selection list.` : `Found ${customCount} custom models — they're in the selection list.`)
        : L("Своих моделей в папке нет. Положите .gguf и нажмите ещё раз.", "No custom models in the folder. Put a .gguf there and press again."),
      "ok",
    );
  });
});
$("setMemClear").addEventListener("click", () => {
  settingsPanel.classList.add("hidden");
  void memoryClear()
    .then(() => reply(L("Выученное забыл — начинаю с чистой памяти.", "Forgot what I learned — starting with a clean slate."), "ok"))
    .catch((e) => reply(String(e), "error"));
});

// ── Настройки модулей (этапы 5–13) ─────────────────────

/** Список модулей с переключателями. */
function renderSkillSettings(): void {
  const list = $("skillList");
  list.innerHTML = "";
  for (const s of skills.allSkills()) {
    if (s.id === "chains") continue; // служебный исполнитель цепочек
    const label = document.createElement("label");
    label.className = "check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = skills.isSkillOn(s.id);
    cb.addEventListener("change", () => skills.setSkillOn(s.id, cb.checked));
    label.appendChild(cb);
    const span = document.createElement("span");
    span.textContent = ` ${s.name} — ${s.desc}`;
    label.appendChild(span);
    list.appendChild(label);
  }
}

/** Постоянная память: счётчик и очистка. */
async function renderFacts(): Promise<void> {
  const count = await invoke<number>("facts_count").catch(() => 0);
  $("factsCount").textContent = count
    ? L(`В постоянной памяти ${count} факт${count === 1 ? "" : count < 5 ? "а" : "ов"}.`, `Long-term memory has ${count} facts.`)
    : L("Постоянная память пуста — скажите «запомни …».", "Long-term memory is empty — say «remember …».");
}
$("setFactsClear").addEventListener("click", () => {
  void invoke("facts_clear")
    .then(() => reply(L("Постоянную память очистил.", "Long-term memory cleared."), "ok"))
    .catch((e) => reply(String(e), "error"))
    .finally(() => void renderFacts());
});

/** Пользовательские команды: автозапуск и удаление. */
function renderCommands(): void {
  const box = $("cmdList");
  box.innerHTML = "";
  const list = skills.allCommands();
  if (!list.length) {
    box.textContent = L("Команд пока нет.", "No commands yet.");
    return;
  }
  for (const c of list) {
    const row = document.createElement("div");
    row.className = "cmd-row";
    const name = document.createElement("span");
    name.textContent = `«${c.name}» — ${c.phrases.join(", ")}`;
    name.title = c.steps.map((s) => s.action).join(" → ");
    const startLabel = document.createElement("label");
    startLabel.className = "check";
    const startCb = document.createElement("input");
    startCb.type = "checkbox";
    startCb.checked = c.startup;
    startCb.title = L("Выполнять при запуске АРТУСА", "Run when ARTUS starts");
    startCb.addEventListener("change", () => skills.setStartup(c.name, startCb.checked));
    startLabel.appendChild(startCb);
    startLabel.appendChild(document.createTextNode(L(" при старте", " at startup")));
    const del = document.createElement("button");
    del.textContent = "✕";
    del.title = L("Удалить команду", "Delete command");
    del.addEventListener("click", () => {
      skills.deleteCommand(c.name);
      renderCommands();
    });
    row.append(name, startLabel, del);
    box.appendChild(row);
  }
}

/** QR ссылки пульта (SVG от Rust) → элемент. В VPN-сетях приоритет у адреса
 *  Tailscale/ZeroTier (100.x.y.z) — телефон из другой сети подключится по нему. */
async function showRemoteQr(target: HTMLElement, hint?: HTMLElement): Promise<string | null> {
  try {
    const st = await invoke<{ urls: { ip: string; url_with_token: string }[]; url_with_token: string }>("remote_status");
    const vpn = st.urls?.find((u) => u.ip.startsWith("100."));
    const link = vpn?.url_with_token ?? st.url_with_token;
    if (!link) return null;
    const svg = await invoke<string>("remote_qr", { data: link });
    target.innerHTML = svg;
    target.hidden = false;
    if (hint) {
      hint.hidden = false;
      hint.textContent = L(
        vpn
          ? "Наведите камеру телефона — адрес VPN (работает из любой сети). Первый раз: «Дополнительно» → «Перейти на сайт» (само-подписанный сертификат)."
          : "Наведите камеру телефона — ссылка откроется сама. Первый раз: «Дополнительно» → «Перейти на сайт» (само-подписанный сертификат).",
        vpn
          ? "Point your phone camera here — VPN address (works from any network). First time: «Details» → «Proceed» (self-signed certificate)."
          : "Point your phone camera here — the link opens itself. First time: «Details» → «Proceed» (self-signed certificate).",
      );
    }
    return link;
  } catch {
    target.hidden = true;
    if (hint) hint.hidden = true;
    return null;
  }
}

/** Пульт с телефона: статус и ссылки (все адреса хоста — LAN и VPN-адаптеры). */
async function renderRemote(): Promise<void> {
  try {
    const st = await invoke<{ running: boolean; url_with_token: string; urls: { ip: string; url_with_token: string }[] }>("remote_status");
    $("remoteStatus").textContent = st.running ? L("Пульт работает.", "Remote is running.") : L("Пульт выключен.", "Remote is off.");
    if (st.running && st.urls?.length > 1) {
      // телефон в другой сети (мобильный интернет) — подключается по VPN-адресу
      // адаптера Tailscale/ZeroTier (100.x.y.z); показываем все варианты
      const lines = st.urls.map((u) => `${u.url_with_token} (${u.ip})`);
      $("remoteUrl").textContent = L(`Ссылки для телефона:\n${lines.join("\n")}`, `Phone links:\n${lines.join("\n")}`);
    } else {
      $("remoteUrl").textContent = st.running && st.url_with_token ? L(`Ссылка для телефона: ${st.url_with_token}`, `Phone link: ${st.url_with_token}`) : "";
    }
    if (st.running) {
      await showRemoteQr($("remoteQr"), $("remoteQrHint"));
    } else {
      $("remoteQr").hidden = true;
      $("remoteQrHint").hidden = true;
    }
  } catch {
    $("remoteStatus").textContent = L("Пульт выключен.", "Remote is off.");
  }
}
$("setRemoteToggle").addEventListener("click", () => {
  void (async () => {
    const st = await invoke<{ running: boolean }>("remote_status").catch(() => ({ running: false }));
    if (st.running) {
      await invoke("remote_stop");
      reply(L("Пульт остановил.", "Remote stopped."), "ok");
    } else {
      const res = await invoke<{ url_with_token: string }>("remote_start").catch((e) => {
        reply(L(`Пульт не запустился: ${e}`, `Remote failed to start: ${e}`), "error");
        return null;
      });
      if (res?.url_with_token) {
        reply(L("Пульт запущен — ссылка в настройках, откройте её на телефоне.", "Remote started — the link is in settings, open it on your phone."), "ok");
      }
    }
    await renderRemote();
  })();
});

/** Библиотека документов: статус, папка, переиндексация. */
async function renderDocs(): Promise<void> {
  try {
    const st = await invoke<{ files: number; chunks: number; dir: string }>("docs_status");
    $("docsStatusText").textContent = L(`${st.files} файлов, ${st.chunks} чанков.\n${st.dir}`, `${st.files} files, ${st.chunks} chunks.\n${st.dir}`);
  } catch {
    $("docsStatusText").textContent = L("Библиотека не индексирована.", "The library is not indexed.");
  }
}
$("setDocsOpen").addEventListener("click", () => void invoke("docs_open_dir").catch(() => {}));
$("setDocsReindex").addEventListener("click", () => {
  void (async () => {
    try {
      await invoke("docs_index_clear");
      const res = await invoke<{ files: unknown[]; chunks: number }>("docs_reindex");
      reply(L(`Библиотека: ${res.files.length} файлов, ${res.chunks} чанков.`, `Library: ${res.files.length} files, ${res.chunks} chunks.`), "ok");
    } catch (e) {
      reply(String(e), "error");
    }
    await renderDocs();
  })();
});

// Навыки: папка, пример, перечитывание
$("setSkillsOpen").addEventListener("click", () => void invoke("skills_open_dir").catch(() => {}));
$("setSkillsSample").addEventListener("click", () => {
  void invoke<string>("skills_create_sample")
    .then((p) => reply(L(`Пример навыка создал: ${p}`, `Sample skill created: ${p}`), "ok"))
    .catch((e) => reply(String(e), "error"));
});
$("setSkillsReload").addEventListener("click", () => {
  void skills.reloadTomlSkills().then((r) => {
    $("skillsStatus").textContent = L(`Навыков подключено: ${r.ok}${r.errors.length ? `, ошибок: ${r.errors.length}` : ""}`, `Skills loaded: ${r.ok}${r.errors.length ? `, errors: ${r.errors.length}` : ""}`);
    reply(L(`Навыки перечитал: рабочих ${r.ok}${r.errors.length ? `, с ошибками ${r.errors.length}` : ""}.`, `Skills reloaded: working ${r.ok}${r.errors.length ? `, with errors ${r.errors.length}` : ""}.`), "ok");
    if (IS_SETTINGS) {
      // реестр навыков — модуль-массив КОНКРЕТНОГО окна: перечитывать надо
      // и в главном окне, иначе «Перечитать навыки» из ⚙ было холостой
      void import("@tauri-apps/api/event").then(({ emit }) => emit("skills-reloaded"));
    }
  });
});
$("setRescan").addEventListener("click", () => {
  settingsPanel.classList.add("hidden");
  typing(true);
  invoke<unknown[]>("scan_apps")
    .then((apps) => reply(L(`Пересканировал: ${apps.length} программ.`, `Rescanned: ${apps.length} programs.`), "ok"))
    .catch((e) => handleAppsError(e))
    .finally(() => typing(false));
});
$<HTMLInputElement>("setScan").addEventListener("change", (e) => {
  const allowed = (e.currentTarget as HTMLInputElement).checked;
  void invoke("set_apps_permission", { allowed })
    .then((apps) => {
      reply(
        allowed
          ? L(`Сканирование разрешено. Собрал индекс: ${apps} программ.`, `Scanning allowed. Built the index: ${apps} programs.`)
          : L("Сканирование программ отключено.", "Program scanning is off."),
      );
    })
    .catch((err) => reply(String(err), "error"));
});

// ── Телефон по Wi-Fi (adb over TCP): сопряжение и подключение ──
async function refreshWifiDevices(): Promise<void> {
  try {
    const devs = await invoke<string[]>("phone_wifi_devices");
    $("wifiStatus").textContent = devs.length
      ? L(`adb-устройства:\n${devs.join("\n")}`, `adb devices:\n${devs.join("\n")}`)
      : L("adb-устройств нет — подключите кабелем или по Wi-Fi.", "No adb devices — connect by cable or Wi-Fi.");
  } catch {
    $("wifiStatus").textContent = "";
  }
}
$("setWifiPair").addEventListener("click", () => {
  void (async () => {
    try {
      const msg = await invoke<string>("phone_wifi_pair", {
        addr: $<HTMLInputElement>("setWifiPairAddr").value.trim(),
        code: $<HTMLInputElement>("setWifiCode").value.trim(),
      });
      reply(msg, "ok");
      $("wifiStatus").textContent = msg;
    } catch (e) {
      reply(String(e), "error");
      $("wifiStatus").textContent = String(e);
    }
    await refreshWifiDevices();
  })();
});
$("setWifiConnectBtn").addEventListener("click", () => {
  void (async () => {
    try {
      const msg = await invoke<string>("phone_wifi_connect", {
        addr: $<HTMLInputElement>("setWifiAddr").value.trim(),
      });
      reply(msg, "ok");
      $("wifiStatus").textContent = msg;
    } catch (e) {
      reply(String(e), "error");
      $("wifiStatus").textContent = String(e);
    }
    await refreshWifiDevices();
  })();
});
/** Ползунок «0–100» → доля 0..1. 0% валиден (Math.trunc от «0» не подменяется
 *  дефолтом через ||), дефолт — только для NaN/пустого значения. */
function clampPct(raw: string, fallbackPct: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || raw.trim() === "") return fallbackPct / 100;
  return Math.min(100, Math.max(0, n)) / 100;
}

$("setSave").addEventListener("click", () => {
  const sttModel = $<HTMLSelectElement>("setSttModel").value;
  const sttGpu = $<HTMLInputElement>("setSttGpu").checked;
  // Модель распознавания должна быть на диске до сохранения — докачиваем.
  void (async () => {
    try {
      const statuses = await invoke<{ id: string; downloaded: boolean }[]>("stt_models_status");
      const need = statuses.find((m) => m.id === sttModel && !m.downloaded);
      if (need) {
        typing(true);
        llmProgress(L(`Скачиваю модель распознавания (${sttModel})… 0%`, `Downloading the recognition model (${sttModel})… 0%`));
        const off = await listen<{ id: string; percent: number }>("stt-dl", (e) => {
          if (e.payload.id === sttModel) {
            llmProgress(L(`Скачиваю модель распознавания (${sttModel})… ${e.payload.percent}%`, `Downloading the recognition model (${sttModel})… ${e.payload.percent}%`));
          }
        });
        try {
          await invoke("stt_download_model", { id: sttModel });
          llmProgressDone();
          reply(L(`Модель распознавания «${sttModel}» скачана.`, `Recognition model «${sttModel}» downloaded.`), "ok");
        } finally {
          off();
        }
      }
      // Этап 42: выбран GigaAM — модель варианта должна быть на диске до сохранения.
      const sttEngine = $<HTMLSelectElement>("setSttEngine").value;
      if (sttEngine === "gigaam" || sttEngine === "gigaam-multi") {
        const variant = sttEngine === "gigaam-multi" ? "gigaam-multi" : "gigaam";
        const ready = await invoke<boolean>("gigaam_status", { variant });
        if (!ready) {
          const mega = variant === "gigaam-multi" ? "GigaAM Multilingual (225 МБ)" : "GigaAM v2 (236 МБ)";
          const megaEn = variant === "gigaam-multi" ? "GigaAM Multilingual (225 MB)" : "GigaAM v2 (236 MB)";
          typing(true);
          llmProgress(L(`Скачиваю ${mega}… 0%`, `Downloading ${megaEn}… 0%`));
          const off = await listen<{ id: string; percent: number }>("stt-dl", (e) => {
            if (e.payload.id === variant) {
              llmProgress(L(`Скачиваю ${mega}… ${e.payload.percent}%`, `Downloading ${megaEn}… ${e.payload.percent}%`));
            }
          });
          try {
            await invoke("gigaam_download", { variant });
            llmProgressDone();
            reply(L(`${mega} скачан — распознавание переключится после перезапуска голоса.`, `${megaEn} downloaded — recognition switches after the voice engine restarts.`), "ok");
          } finally {
            off();
          }
        }
      }
    } catch (e) {
      llmProgressDone();
      reply(L(`Не смог скачать модель распознавания: ${e}. Оставил прежнюю.`, `Couldn't download the recognition model: ${e}. Keeping the previous one.`), "error");
    }
    settings = {
      // базой берём СВЕЖЕЕ состояние из хранилища: пока окно ⚙ открыто,
      // голосом могли изменить шёпот/язык/уведомления — снимок на момент
      // открытия окна затирал бы эти изменения
      ...loadSettings(),
      sttUrl: $<HTMLInputElement>("setSttUrl").value.trim(),
      phoneSerial: $<HTMLInputElement>("setSerial").value.trim(),
      city: $<HTMLInputElement>("setCity").value.trim(),
      ttsMode: $<HTMLSelectElement>("setTtsMode").value as Settings["ttsMode"],
      speechRate: Number($<HTMLSelectElement>("setSpeechRate").value) || 1,
      // ползунки: 0% валиден — «|| дефолт» превратил бы ноль в дефолт
      speechVolume: clampPct($<HTMLInputElement>("setSpeechVolume").value, 70),
      whisperVolume: clampPct($<HTMLInputElement>("setWhisperVolume").value, 20),
      uiLang: $<HTMLSelectElement>("setUiLang").value === "en" ? "en" : "ru",
      speechVolumeMigrated: true,
      micDevice: $<HTMLSelectElement>("setMic").value,
      tts: true,
      neuralTts: true,
      piperVoice: $<HTMLSelectElement>("setPiperVoice").value || loadSettings().piperVoice,
      wakeMode: $<HTMLInputElement>("setWake").checked,
      bargeIn: $<HTMLInputElement>("setBargeIn").checked,
      sttVad: $<HTMLInputElement>("setSttVad").checked,
      sttEngine: $<HTMLSelectElement>("setSttEngine").value === "gigaam" ? "gigaam" : "whisper",
      nightWhisper: $<HTMLInputElement>("setNightWhisper").checked,
      notifsSpeak: $<HTMLInputElement>("setNotifsSpeak").checked,
      musicDir: $<HTMLInputElement>("setMusicDir").value.trim(),
      haUrl: $<HTMLInputElement>("setHaUrl").value.trim(),
      mailHost: $<HTMLInputElement>("setMailHost").value.trim(),
      mailPort: Math.min(65535, Math.max(1, parseInt($<HTMLInputElement>("setMailPort").value, 10) || 993)),
      mailUser: $<HTMLInputElement>("setMailUser").value.trim(),
      streamsTwitch: $<HTMLInputElement>("setStreamsTwitch").value.trim(),
      streamsYoutube: $<HTMLInputElement>("setStreamsYoutube").value.trim(),
      // хоткеи: капчер в ⚙ пишет красивый вид — сохраняем нормализованные combo
      ...Object.fromEntries(
        Object.entries(hotkeysFromForm()).map(([k, v]) => [k, v]),
      ) as Pick<Settings, "hotkeyWindow" | "hotkeyMute" | "hotkeyDictation" | "hotkeySettings" | "hotkeyChat">,
      llmMode: $<HTMLSelectElement>("setLlmMode").value as Settings["llmMode"],
      llmEngine: $<HTMLSelectElement>("setLlmEngine").value as Settings["llmEngine"],
      llmModel: $<HTMLSelectElement>("setLlmModel").value,
      sttModel,
      sttGpu,
      sileroVoice: $<HTMLSelectElement>("setSileroVoice").value || "baya",
    };
    // ключи — в DPAPI-хранилище, НЕ в localStorage
    void setSecret("sttKey", $<HTMLInputElement>("setSttKey").value.trim());
    void setSecret("haToken", $<HTMLInputElement>("setHaToken").value.trim());
    void setSecret("mailPass", $<HTMLInputElement>("setMailPass").value.trim());
    void setSecret("twitchClientId", $<HTMLInputElement>("setTwitchClientId").value.trim());
    void setSecret("twitchSecret", $<HTMLInputElement>("setTwitchSecret").value.trim());
    saveSettings(settings);
    if (IS_SETTINGS) {
      // главное окно перечитает настройки, подготовит движок/wake, подтвердит
      // голосом и вернёт состояние — окно настроек просто закрывается
      // (говорить из него нельзя: оно умирает вместе с синтезом речи)
      await import("@tauri-apps/api/event").then(({ emit }) => emit("settings-changed"));
      void getCurrentWindow().close();
      return;
    }
    settingsPanel.classList.add("hidden");
    reply(L("Настройки сохранены.", "Settings saved."));
    applySettingsSideEffects();
  })();
});

/** Побочные эффекты применённых настроек: движок умного режима, wake word,
 *  перебивание голосом. Выполняется в ГЛАВНОМ окне (у окна настроек после
 *  закрытия нет голоса). */
function applySettingsSideEffects(): void {
  void invoke("stt_set_barge", { enabled: settings.bargeIn }).catch(() => {});
  // этап 34: выбранный голос Piper отсутствует → скачать с прогрессом
  void (async () => {
    try {
      const installed = await invoke<string[]>("piper_voices");
      if (installed.includes(settings.piperVoice)) return;
      typing(true);
      const el = addMsg("artus", L(`Скачиваю голос Piper ${settings.piperVoice}… 0%`, `Downloading the Piper voice ${settings.piperVoice}… 0%`), "progress");
      const off = await listen<{ pct: number }>("piper-dl", (e) => {
        el.textContent = L(`Скачиваю голос Piper ${settings.piperVoice}… ${e.payload.pct}%`, `Downloading the Piper voice ${settings.piperVoice}… ${e.payload.pct}%`);
      });
      try {
        await invoke("piper_download_voice", { name: settings.piperVoice });
        el.classList.remove("progress");
        el.textContent = L(`Голос ${settings.piperVoice} установлен.`, `Voice ${settings.piperVoice} installed.`);
        // кэш «Piper en недоступен» сбрасываем: голос мог докачаться в этом же сеансе
        resetPiperEnCache();
        logChat("artus", `Голос Piper установлен: ${settings.piperVoice}`, true, "piper:voice");
      } catch (e) {
        el.classList.remove("progress");
        el.textContent = L(`Голос Piper не скачался: ${e}`, `Piper voice download failed: ${e}`);
        logChat("artus", `Голос Piper: ошибка скачивания (${e})`, false, "piper:voice");
      } finally {
        off();
        typing(false);
      }
    } catch {
      // piper_voices недоступен — не критично
    }
  })();
  // При включении умного режима сразу готовим движок (докачиваем, если нужно)
  if (settings.llmMode === "on" && !settingsPanelWasLlmOn) {
    typing(true);
    void ensureLlmReady(settings.llmModel, settings.llmEngine, llmProgress)
      .then(() => {
        llmProgressDone();
        reply(L("Умный режим готов: движок и модель на месте, всё работает офлайн.", "Smart mode is ready: the engine and model are in place, everything works offline."), "ok");
      })
      .catch((e) => {
        llmProgressDone();
        reply(String(e), "error");
      })
      .finally(() => typing(false));
  }
  settingsPanelWasLlmOn = settings.llmMode === "on";
  // wake word поднимется заново с новой моделью/движком.
  // stop ДО start и дождавшись его: без await stop мог обработаться после start
  if (settings.wakeMode) {
    void invoke("stt_stop")
      .catch(() => {})
      .then(() => invoke("stt_start", {
        device: settings.micDevice || null,
        model: settings.sttModel,
        gpu: settings.sttGpu,
        vad: settings.sttVad,
        engine: settings.sttEngine,
      }).catch(() => {}));
  }
}

// ── Голосовая активация (wake word «Артус») ──────────────────────────────
$<HTMLInputElement>("setWake").addEventListener("change", (e) => {
  const on = (e.currentTarget as HTMLInputElement).checked;
  if (IS_SETTINGS) {
    // окно настроек НЕ запускает движок (главное окно применит через
    // settings-changed) и НЕ сохраняет весь свой снимок настроек — только поле
    const fresh = loadSettings();
    fresh.wakeMode = on;
    saveSettings(fresh);
    return;
  }
  const fresh = loadSettings();
  fresh.wakeMode = on;
  saveSettings(fresh);
  settings = fresh;
  if (on) {
    typing(true);
    // stop ДО start и дождавшись его: иначе команды могут обработаться
    // бэкендом в обратном порядке и движок не поднимется
    invoke("stt_stop")
      .catch(() => {})
      .then(() => invoke("stt_start", {
        device: fresh.micDevice || null,
        model: fresh.sttModel,
        gpu: fresh.sttGpu,
        vad: fresh.sttVad,
        engine: fresh.sttEngine,
      }))
      .then(() => reply(L("Слушаю по имени. Скажите: «Артус, который час» — и не трогайте клавиатуру.", "Listening for my name. Say: «Artus, what time is it» — and don't touch the keyboard."), "ok"))
      .catch((err) => {
        reply(String(err), "error");
        const rollback = loadSettings();
        rollback.wakeMode = false;
        saveSettings(rollback);
        settings = rollback;
        $<HTMLInputElement>("setWake").checked = false;
      })
      .finally(() => typing(false));
  } else {
    void invoke("stt_stop").catch(() => {});
    reply(L("Голосовая активация выключена.", "Wake word is off."));
  }
});

type SttEvent = { type: string; text?: string; message?: string; muted?: boolean };
// события распознавания обслуживает ТОЛЬКО главное окно — иначе двойной ввод
if (!IS_SETTINGS) {
  void listen<SttEvent>("stt", (e) => {
    const p = e.payload;
    if (p.type === "wake") {
      // ядро переходит в «слушаю» на 10 секунд, пока копится фраза
      setState("listening", 10000);
      // «Артус» услышан — радио (этап 40) уходит на задний план, чтобы команду
      // было слышно; команды нет — громкость вернётся по таймеру
      duckWhileListening();
      // голосовое подтверждение активации; после озвучки возвращаем «слушаю»
      // (speak на время реплики глушит микрофон — антиэхо)
      void speak(L("Слушаю", "Listening")).then(() => setState("listening", 10000));
    } else if (p.type === "bargein") {
      // перебивание: пользователь заговорил громче озвучки — замолкаем
      // и дослушиваем команду (wake-движок уже в режиме «команда»)
      logChat("artus", L("Перебивание: услышала громкую речь во время ответа — замолкаю и слушаю", "Barge-in: heard loud speech during the reply — going quiet and listening"), true, "stt:bargein");
      stopSpeaking();
      setState("listening", 10000);
      duckWhileListening(); // радио тихо, пока перебивающий говорит команду
    } else if (p.type === "command" && p.text) {
      duckListenDone(); // команда услышана целиком — радио вернётся после ответа
      handleUserTextQueued(p.text);
    } else if (p.type === "gigaam-ready") {
      // Этап 42: модель GigaAM докачалась в фоне — перезапускаем голос,
      // чтобы движок сразу стал рабочим (до этого отвечал whisper)
      const s = loadSettings();
      if (s.wakeMode && (s.sttEngine === "gigaam" || s.sttEngine === "gigaam-multi")) {
        reply(L("GigaAM скачан — переключаю распознавание.", "GigaAM downloaded — switching recognition."), "ok");
        void invoke("stt_stop")
          .catch(() => {})
          .then(() => invoke("stt_start", {
            device: s.micDevice || null,
            model: s.sttModel,
            gpu: s.sttGpu,
            vad: s.sttVad,
            engine: s.sttEngine,
          }).catch(() => {}));
      }
    } else if (p.type === "muted") {
      reply(p.muted
        ? L(
            `Прослушивание приостановлено. ${hkPretty(loadSettings().hotkeyMute)} — продолжить.`,
            `Listening paused. ${hkPretty(loadSettings().hotkeyMute)} to resume.`,
          )
        : L("Снова слушаю по имени.", "Listening for my name again."));
    } else if (p.type === "error") {
      reply(L(`Голосовая активация: ${p.message ?? "ошибка"}`, `Wake word: ${p.message ?? "error"}`), "error");
      const fresh = loadSettings();
      fresh.wakeMode = false;
      saveSettings(fresh);
      settings = fresh;
      $<HTMLInputElement>("setWake").checked = false;
    }
  });
}
// окно настроек сообщило: настройки сохранены — перечитываем, применяем,
// подтверждаем голосом (это делает только главное окно) и сбрасываем состояние
if (!IS_SETTINGS) {
  void listen("settings-changed", () => {
    settings = loadSettings();
    if (settings.ttsMode === "off") stopSpeaking();
    applySettingsSideEffects();
    // хоткеи могли поменять в ⚙ — перерегистрируем по новым значениям
    void registerHotkeys();
    reply(L("Настройки сохранены.", "Settings saved."), "ok");
  });
}
$("confirmYes").addEventListener("click", () => resolveConfirm(true));
$("confirmNo").addEventListener("click", () => resolveConfirm(false));

// Разрешение на сканирование программ
$("permAllow").addEventListener("click", () => {
  hidePermissionDialog();
  void invoke("set_apps_permission", { allowed: true }).then((apps) => {
    reply(L(`Принято. Собрал индекс: ${apps} программ — теперь я могу запускать их по названию.`, `Done. Built the index: ${apps} programs — now I can launch them by name.`), "ok");
  }).catch((e) => reply(String(e), "error"));
});
$("permDeny").addEventListener("click", () => {
  hidePermissionDialog();
  void invoke("set_apps_permission", { allowed: false }).catch(() => {});
  reply(L("Хорошо, ограничусь системными программами. Разрешение можно дать позже в настройках (⚙).", "Fine, I'll stick to system programs. You can grant permission later in settings (⚙)."));
});

// Подсказки-чипы — обе локали: в EN-интерфейсе русские кнопки недопустимы (AGENTS.md)
const suggestionPairs: [string, string][] = [
  [L("что ты умеешь", "what can you do"), "что ты умеешь|what can you do"],
  [L("запусти стим", "launch steam"), "запусти стим|launch steam"],
  [L("который час", "what time is it"), "который час|what time is it"],
  [L("статус системы", "system status"), "статус системы|system status"],
  [L("статус телефона", "phone status"), "статус телефона|phone status"],
  [L("скриншот", "screenshot"), "скриншот|screenshot"],
  [L("погода", "weather"), "погода|weather"],
  [L("напомни через 5 минут перерыв", "remind me in 5 minutes — break"), "напомни через 5 минут перерыв|remind me in 5 minutes break"],
  [L("процессы", "processes"), "процессы|processes"],
];
const sugg = $("suggestions");
function renderSuggestions(): void {
  sugg.innerHTML = "";
  for (const [label, phrase] of suggestionPairs) {
    const b = document.createElement("button");
    b.textContent = label;
    // в команду уходит фраза НА ЯЗЫКЕ ИНТЕРФЕЙСА (матчеры обеих локалей её знают)
    const cmd = phrase.split("|")[getLang() === "en" ? 1 : 0];
    b.addEventListener("click", () => handleUserTextQueued(cmd));
    sugg.appendChild(b);
  }
}
renderSuggestions();

// Напоминания: озвучивает и показывает только главное окно
// (setReminderHandler сам игнорирует окно настроек, но и не регистрируем зря)
if (!IS_SETTINGS) {
  setReminderHandler((text) => {
    addMsg("artus", text, "ok");
    speak(text, true);
  });
  // глобальные хоткеи: перекрываем boot-дефолты пользовательскими из ⚙
  trace("frontend: skills initialized, calling registerHotkeys");
  void registerHotkeys();
  // хоткей «чат» приходит из Rust-реестра (hotkeys.rs) — состояние знает окно
  void listen("hotkeys-chat", () => {
    chatVisible = !chatVisible;
    void applyChatVisible();
  });
}

// ── Модули (этапы 5–13) ────────────────────────────────
// всё, что живёт один раз на приложение, — только в главном окне
if (!IS_SETTINGS) {
  // init: подписки модулей на события Rust (диктовка, пульт, тики будильников)
  for (const s of skills.allSkills()) s.init?.(skillCtx);
  // TOML-навыки из папки skills\ — перечитываем при каждом старте
  void skills.reloadTomlSkills().then((r) => {
    for (const err of r.errors) console.warn("навык:", err);
  });
  // «Перечитать навыки» из окна настроек: реестр — модуль-массив конкретного
  // окна, главное окно должно перечитать само
  void listen("skills-reloaded", () => {
    void skills.reloadTomlSkills();
  });
  // команды с автозапуском (этап 8) — чуть позже старта, когда всё поднялось.
  // Идут через общую очередь фраз: параллельно с первой командой пользователя
  // они затирали бы lastArtus/pendingOptions, а исключение execute оставалось
  // бы необработанным
  setTimeout(() => {
    userTaskQueue = userTaskQueue
      .then(() => skills.runStartupCommands((i) => execute(i)))
      .catch((e) => reportJsError("startup-commands", e));
  }, 4000);
}

applyStaticI18n(); // этап 33: статические подписи ⚙ на языке интерфейса

if (!IS_SETTINGS) {
  // Приветствие по времени суток (и голосом, если озвучка включена) — этап 33: L()
  const hour = new Date().getHours();
  const hello =
    hour >= 5 && hour < 12 ? L("Доброе утро", "Good morning") :
    hour >= 12 && hour < 17 ? L("Добрый день", "Good afternoon") :
    hour >= 17 && hour < 22 ? L("Добрый вечер", "Good evening") :
    L("Доброй ночи", "Good night");
  addMsg("artus", L(
    `${hello}. Чат скрыт — скажите «покажи свой чат». Управление голосом: «Артус, …» или Ctrl+Alt+D.`,
    `${hello}. The chat is hidden — say «show the chat». Voice control: «Artus, …» or Ctrl+Alt+D.`,
  ));
  // даём движкам озвучки пару секунд подняться (Silero стартует дольше всех)
  setTimeout(() => void speak(L(`${hello}. Все системы в норме.`, `${hello}. All systems are up.`)), 2500);
  void checkPermissionOnBoot();

  // Wake word включён в прошлый раз — поднимаем прослушивание сразу
  void invoke("stt_set_barge", { enabled: settings.bargeIn }).catch(() => {});
  if (settings.wakeMode) {
    void invoke("stt_start", {
      device: settings.micDevice || null,
      model: settings.sttModel,
      gpu: settings.sttGpu,
      vad: settings.sttVad,
      engine: settings.sttEngine,
    }).catch((e) => {
      reply(L(`Голосовая активация не запустилась: ${e}`, `Wake word failed to start: ${e}`), "error");
      settings.wakeMode = false;
      saveSettings(settings);
    });
  }

  // стартуем в режиме оверлея: чат скрыт, клики проходят сквозь окно
  void applyChatVisible();
}
