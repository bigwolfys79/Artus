import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { parse, fixLayout, type Intent } from "./brain";
import { loadSettings, saveSettings, type Settings } from "./settings";
import { speak, stopSpeaking } from "./tts";
import { SpeechInput } from "./stt";
import { addReminder, setReminderHandler } from "./reminders";
import { setState } from "./core";
import { cancelChain } from "./core";
import { initNeural } from "./neural";
import { askLlm, ensureLlmReady, forgetConversation, rememberPhrase, rememberReply, resolveMissedApp } from "./llm";
import { memoryAdd, memoryClear, memoryLookup, type MemoryEntry } from "./memory";
import { numToRu, numToRuGen, plural, percents } from "./ru-speech";
import { artusVoice } from "./gender";
import { L, getLang, applyStaticI18n } from "./i18n";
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
};

// Контекст выбора программы: «плеер» → список вариантов → «2» / «второй» / «Iptvplayer»
interface AppOption { name: string; kind: string; path: string }
interface LaunchOutcome { status: "launched" | "options" | "not_found"; message: string; options: AppOption[] }
let pendingOptions: AppOption[] | null = null;
let pendingOptionsTimer = 0;
let appsOffset = 0;

/** Запомнить варианты программ на 60 секунд: живущий вечно список ловил
 *  случайные совпадения по подстроке из любых поздних фраз. */
function setPendingOptions(opts: AppOption[]): void {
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
      done.textContent = mark === "like" ? "запомнил ✓" : "отметил как ошибку";
      done.className = "fb-note";
      fb.replaceWith(done);
    });
    return b;
  };
  fb.appendChild(mk("👍", "Верно — запомнить это действие", "like"));
  fb.appendChild(mk("👎", "Неверно — пометить как ошибку", "dislike"));
  msgDiv.appendChild(fb);
}

function addImage(dataUrl: string): void {
  const div = addMsg("artus", "Экран телефона:");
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
  statusLine.textContent = `личный ассистент · ${s}`;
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
    speak("Подтвердите действие");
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
    reply("Отменил.");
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
      def.textContent = "Системный по умолчанию";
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
  btn.textContent = "Слушаю… скажите что-нибудь";
  btn.setAttribute("disabled", "true");
  const dev = $<HTMLSelectElement>("setMic").value || null;
  void invoke<number>("stt_test", { device: dev })
    .then((peak) => {
      if (peak >= 5) {
        reply(`Слышу вас отлично (уровень ${peak}%). Микрофон работает.`, "ok");
      } else if (peak > 0) {
        reply(`Слышу очень тихо (${peak}%) — поднесите микрофон ближе или выберите другое устройство.`, "error");
      } else {
        reply("Ноль звука. Выберите другой микрофон или проверьте, что он включён в системе.", "error");
      }
    })
    .catch((e) => reply(String(e), "error"))
    .finally(() => {
      btn.textContent = "Проверить микрофон (скажи что-нибудь)";
      btn.removeAttribute("disabled");
    });
}
$("setMicTest").addEventListener("click", () => testMic());

// ── Разрешение на сканирование программ ────────────────
async function handleAppsError(e: unknown): Promise<void> {
  if (String(e).includes("SCAN_NOT_ALLOWED")) {
    showPermissionDialog();
    reply("Нужно разрешение на сканирование программ — открыл запрос.");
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
      reply("Чат открыт. «скрой свой чат» — уберу.", "ok");
      break;
    case "hideChat":
      chatVisible = false;
      await applyChatVisible();
      reply("Чат скрыл — работаю как оверлей. «покажи свой чат» — верну.", "ok");
      break;
    case "openSettings":
      await invoke("open_settings").catch((e) => reply(String(e), "error"));
      break;
    case "openHelp":
      await invoke("open_help").catch((e) => reply(String(e), "error"));
      reply("Справка открыта", "ok", "Открыл справку");
      break;
    case "closeHelp":
      await invoke("close_help").catch((e) => reply(String(e), "error"));
      reply("Справку закрыл", "ok", "Выполняю");
      break;
    case "overlayPass": {
      passClicks = intent.params.pass !== false;
      await applyChatVisible();
      reply(
        passClicks
          ? "Пропускаю клики сквозь окно — перетаскивание отключится. «верни управление» — верну."
          : "Управление окном вернул: можно перетаскивать за анимацию.",
        "ok",
      );
      break;
    }

    case "help": {
      const HELP_RU = [
        "Вот что я умею:",
        "",
        "🖥 ПК:",
        "• «запусти плеер» — найдёт похожие и предложит выбрать номер",
        "• «погода в Москве» — голосом; «открой погоду» — сайт",
        "• «запусти стим» / «открой хром» — любая программа из меню Пуск",
        "• «список программ» / «а следующие» / «пересканируй программы»",
        "• «открой youtube.com»",
        "• «найди в интернете беспроводные наушники»",
        "• «погода в Москве»",
        "• «громче» / «тише» / «выключи звук»",
        "• «яркость 50»",
        "• «скриншот»",
        "• «пауза» / «продолжай» / «промотай вперёд на 30 секунд» — плеер в фокусе",
        "• «процессы» / «убей процесс notepad»",
        "• «выключи компьютер» / «перезагрузи» / «спящий режим» / «заблокируй»",
        "• «статус системы»",
        "",
        "📱 Телефон (через ADB):",
        "• «статус телефона»",
        "• «позвони +79161234567»",
        "• «напиши +79161234567 встречаюсь через час»",
        "• «открой com.whatsapp на телефоне»",
        "• «скрин с телефона»",
        "• «разбуди телефон» / «выключи экран телефона»",
        "",
        "📝 Прочее:",
        "• «напомни через 10 минут выключить плиту» / «напомни в 15:30 встреча»",
        "• «запиши идея проекта» / «мои заметки»",
        "• «найди файл отчёт в C:/Users»",
        "• «скопируй текст…» / «что в буфере»",
        "• «отчёт» — журнал с результатами, «очисти лог»",
        "",
        "🧠 Умный режим (⚙ → умный режим):",
        "• любая свободная фраза — «включи что-нибудь спокойное», «сделай потише»",
        "• диалог с контекстом: «а теперь погоду, но на завтра»",
        "• обычные вопросы и разговор — «расскажи анекдот»",
        "• «забудь разговор» — очистить контекст диалога",
        "",
        "🧩 Модули:",
        "• «запомни …» / «что ты помнишь про …» — постоянная память",
        "• «диктуй» — голос печатается в активное окно (Ctrl+Alt+D — стоп)",
        "• «запомни команду „работа“: открой почту и погоду» — своя команда",
        "• «сверни всё» / «закрой окно» / «переключи окно»",
        "• «разбуди в 7:30» / «напоминай пить воду каждый час»",
        "• «каждый день в 9:00 — работа» — рутина",
        "• «что в документах про …» — поиск по вашей библиотеке",
        "• «включи пульт» — телефон как микрофон по Wi-Fi",
        "• цепочки: «найди отчёт, открой и сделай скриншот»",
        "",
        "✨ Новое:",
        "• «что на сегодня» / «сводка» — погода, будильники, напоминания, факты",
        "• «шёпот» / «говори тише» / «говори громче» — голос АРТУСа; ночной шёпот — в ⚙",
        "• «сколько места на диске» / «температура» / «как компьютер» — система",
        "• «выключи комп через час» / «перезагрузи через 30 минут»",
        "• «что на экране» / «прочитай выделенное» / «объясни выделенное»",
        "• «что я скопировал» / «перескажи буфер» / «переведи буфер»",
        "• «прочитай уведомления» / «читай уведомления» / «не беспокоить»",
        "• «погугли …» — ответ из сети с источниками",
        "• «включи песню …» / «следующий трек» / «какая музыка есть» — библиотека",
        "• «включи радио …» / «добавь радио … <ссылка>»",
        "• «переведи привет на немецкий» — офлайн-переводчик",
        "• «говори по-английски» — язык ответов («говори по-русски» — назад)",
        "• «нажми на Файл» — клик по надписи на экране (с подтверждением)",
        "• «найди телефон» — экран и звук на телефоне (по USB)",
        "• умный дом (⚙ → адрес и токен Home Assistant): «включи свет на кухне», «выключи свет», «включи сцену вечер», «какая температура дома», «поставь 22 градуса», «список устройств»",
      ];
      const HELP_EN = [
        "Here is what I can do:",
        "",
        "🖥 PC:",
        "• «launch steam» — matches programs and offers a numbered choice",
        "• «what's the weather in moscow» — by voice; «weather» — site",
        "• «list programs» / «rescan programs»",
        "• «open youtube.com»",
        "• «google when was Arrival released» — answer with sources",
        "• «volume up» / «volume down» / «mute»",
        "• «take a screenshot»",
        "• «pause» / «continue» — the focused player",
        "• «list processes»",
        "• «shut down the pc» / «restart» / «go to sleep» / «lock»",
        "• «system status»",
        "",
        "📱 Phone (via ADB):",
        "• «phone status»",
        "• «call +79161234567» / «sms +79161234567 see you in an hour»",
        "• «screenshot from phone» / «wake up the phone»",
        "• «find my phone» — screen and sound over USB",
        "",
        "📝 Misc:",
        "• «remind me in 10 minutes to turn off the stove»",
        "• «read the clipboard» / «summarize the clipboard»",
        "• «report» — the command journal, «clear log»",
        "",
        "🧠 Smart mode (⚙ → smart mode):",
        "• any free phrase — «play something calm»",
        "• dialogue with context: «and now the weather for tomorrow»",
        "• ordinary questions and small talk — «tell me a joke»",
        "",
        "🧩 Skills:",
        "• «remember …» / «what do you remember about …» — long-term memory",
        "• «start dictation» — voice types into the active window",
        "• «minimize everything» / «close window» / «switch window»",
        "• «wake me up at 7:30» / «remind me to drink water every hour»",
        "• «what do my documents say about …» — your document library",
        "• chains: «find the report, open it and take a screenshot»",
        "",
        "✨ New:",
        "• «what's on today» / «briefing» — weather + alarms + reminders + facts",
        "• «whisper» / «speak louder» — the assistant's voice volume",
        "• «how much space on the disks» / «temperature» / «how's the pc»",
        "• «shut down the pc in an hour» / «restart in 30 minutes»",
        "• «what's on the screen» / «read the selection» / «translate the selection»",
        "• «what did I copy» / «summarize the clipboard» / «explain the clipboard»",
        "• «read my notifications» / «don't disturb»",
        "• «play the song …» / «next track» / «play radio …»",
        "• «translate привет into english» — offline translator",
        "• «switch to english» / «switch to russian» — interface language",
        "• «click on File» — click a label on screen (with confirmation)",
      ];
      const help = getLang() === "en" ? HELP_EN.join("\n") : HELP_RU.join("\n");
      addMsg("artus", help);
      speak(L("Показал список команд", "Here is the list of commands"));
      break;
    }

    case "time":
      reply(`Сейчас ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`);
      break;

    case "date": {
      const offset = Number(p.offset ?? 0);
      const d = new Date(Date.now() + offset * 86_400_000);
      const when = offset === 1 ? "Завтра" : offset === 2 ? "Послезавтра" : offset === -1 ? "Вчера" : "Сегодня";
      const formatted = d.toLocaleDateString("ru-RU", {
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
            setPendingOptions(outcome.options);
            const lines = outcome.options.map((o, i) => `${i + 1}. ${o.name}`);
            const msg = `${outcome.message}\n\n${lines.join("\n")}\n\nСкажите номер или название.`;
            addMsg("artus", msg);
            speak("Нашёл несколько похожих программ. Назовите номер или название.");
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
              addMsg("artus", `«${p.name}» — это сайт, открываю…`, "progress");
              await openUrl(res.url);
              reply(`Открываю ${res.url}`, "ok");
              return;
            }
            if (res.action === "search") {
              // запрос — точное слово пользователя, а не пересказ модели
              addMsg("artus", `Не знаю такого — ищу в интернете: «${p.name}»…`, "progress");
              reply(await invoke<string>("web_search", { query: String(p.name) }));
              return;
            }
            if (
              res.action === "openApp" &&
              res.name.toLowerCase() !== String(p.name).toLowerCase()
            ) {
              addMsg("artus", `Пробую найти как «${res.name}»…`, "progress");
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
          reply("Чтобы запускать любые программы, разрешите сканирование меню «Пуск».");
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
        addMsg("artus", `Программы ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`);
        logChat("artus", `Показал список программ (${apps.length})`, true);
        speak(`Показал первые ${apps.length} программ`);
      } catch (e) {
        handleAppsError(e);
      } finally { typing(false); }
      break;

    case "nextApps":
      typing(true);
      try {
        const apps = await invoke<string[]>("list_apps", { offset: appsOffset + 80 });
        if (apps.length === 0) {
          reply("Это всё — дальше программ в индексе нет.");
        } else {
          appsOffset += 80;
          const lines = apps.map((a, i) => `${(appsOffset + i + 1).toString().padStart(2)}. ${a}`);
          addMsg("artus", `Программы ${appsOffset + 1}–${appsOffset + apps.length}:\n\n${lines.join("\n")}`);
          logChat("artus", `Показал следующую страницу программ (${apps.length})`, true);
          speak(`Следующие ${apps.length} программ`);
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
          reply(msg, "", "Выполняю");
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
        reply("Скажите «погода в Москве» или укажите город по умолчанию в настройках (⚙).");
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
          ? `Завтра в ${place}: ${w.description}, от ${Math.round(w.tmin)}° до ${Math.round(w.tmax)}°, ветер до ${Math.round(w.wind)} м/с.`
          : `${place}: ${w.description}, ${Math.round(w.temp)}°C (ощущается как ${Math.round(w.feels)}°), ветер ${Math.round(w.wind)} м/с, влажность ${w.hum}%.`;
        // для озвучки — словами, чтобы TTS не читал «°C» и «м/с»
        const spoken = w.tomorrow
          ? `Завтра в ${w.name}: ${w.description}, от ${numToRuGen(w.tmin)} до ${numToRuGen(w.tmax)} ${deg}, ветер до ${numToRuGen(w.wind)} ${plural(w.wind, ["метра", "метров", "метров"])} в секунду.`
          : `${w.name}: ${w.description}, ${numToRu(w.temp)} ${deg}, ощущается как ${numToRu(w.feels)} ${plural(w.feels, ["градус", "градуса", "градусов"])}, ветер ${numToRu(w.wind)} ${plural(w.wind, ["метр", "метра", "метров"])} в секунду, влажность ${percents(w.hum)}.`;
        reply(msg, "ok", spoken);
      } catch (e) {
        reply(`Не смог узнать погоду: ${e}. Могу открыть сайт — скажите «открой погоду».`, "error");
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
        reply("Не удалось изменить яркость — возможно, это стационарный монитор.", "error");
      }
      break;

    case "screenshot":
      typing(true);
      try {
        const path = await invoke<string>("screenshot");
        reply(`Скриншот сохранён: ${path}`);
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
        addMsg("artus", `Топ-10 процессов по памяти:\n\n${lines.join("\n")}`, "ok");
        speak("Показал топ процессов по памяти");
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
          `Компьютер: ${s.computer} (пользователь ${s.user})`,
          `CPU: ${s.cpu_load ?? "?"}% загрузка`,
          `Память: ${memUsed} / ${s.mem_total_gb ?? "?"} ГБ занято`,
          s.battery_percent !== null
            ? `Батарея: ${s.battery_percent}%${s.battery_charging ? " (заряжается)" : ""}`
            : "Батарея: не обнаружена",
        ].join("\n");
        addMsg("artus", lines, "ok");
        speak(`Процессор загружен на ${s.cpu_load ?? 0} процентов`);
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
        reply("Заметок пока нет. Скажите «запиши …».");
      }
      break;
    }

    case "findFile": {
      typing(true);
      try {
        const files = await invoke<FoundFile[]>("find_files", { name: p.name, dir: p.dir, maxDepth: 4 });
        if (files.length === 0) {
          reply("Ничего не нашёл.");
        } else {
          const lines = files.map((f) => `${f.path}  (${fmtBytes(f.size_kb)})`);
          addMsg("artus", `Нашёл ${files.length}:\n\n${lines.join("\n")}`);
          speak(`Нашёл ${files.length} файлов`);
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
        reply(`Не удалось открыть: ${e}`, "error");
      }
      break;

    case "listDir": {
      typing(true);
      try {
        const items = await invoke<FoundFile[]>("list_dir", { path: p.path });
        const lines = items.slice(0, 40).map((f) => `${f.path.split(/[\\/]/).pop()}${f.size_kb ? ` (${fmtBytes(f.size_kb)})` : " (папка)"}`);
        addMsg("artus", `Содержимое ${p.path}:\n\n${lines.join("\n")}`);
        speak(`В папке ${items.length} элементов`);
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
          reply("Телефон не найден. Подключите по USB и разрешите отладку, или проверьте adb devices.");
        } else {
          const batt = st.battery_level !== null ? `, батарея ${st.battery_level}%${st.charging ? " (заряжается)" : ""}` : "";
          const battSpoken = st.battery_level !== null
            ? `, батарея ${percents(st.battery_level)}${st.charging ? ", заряжается" : ""}`
            : "";
          reply(`Телефон на связи: ${st.model || st.serial}${batt}`, "", `Телефон на связи: ${st.model || st.serial}${battSpoken}.`);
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
            reply(`Приложение «${p.package}» на телефоне не найдено.`, "error");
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
          reply(`Скриншот сохранён: ${data}`);
        }
      } catch (e) {
        reply(String(e), "error");
      } finally { typing(false); }
      break;

    case "phonePkgs": {
      typing(true);
      try {
        const pkgs = await invoke<string[]>("phone_list_packages", { filter: p.filter, serial: serial() });
        addMsg("artus", pkgs.length ? `Приложения:\n\n${pkgs.join("\n")}` : "Ничего не найдено.");
        speak(`Найдено ${pkgs.length} приложений`);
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
        reply(text ? `В буфере: ${text}` : "Буфер пуст.");
      } catch (e) {
        reply(String(e), "error");
      }
      break;

    case "log": {
      const entries = await invoke<LogEntry[]>("get_log", { limit: 50 });
      if (entries.length === 0) {
        reply("Журнал пуст.");
      } else {
        const lines = entries.map((e) => {
          const who = e.kind === "user" ? "Вы" : "АРТУС";
          const mark = e.ok ? "✓" : "✗";
          const det = e.detail ? `  [${e.detail}]` : "";
          return `${e.ts}  ${mark} ${who}: ${e.text}${det}`;
        });
        addMsg("artus", `Журнал (${entries.length}, свежие сверху):\n\n${lines.join("\n")}`);
        speak(`В журнале ${entries.length} записей`);
      }
      break;
    }

    case "rescanApps":
      typing(true);
      try {
        const apps = await invoke<unknown[]>("scan_apps");
        appsOffset = 0;
        reply(`Пересканировал: ${apps.length} программ в индексе.`, "ok");
      } catch (e) {
        handleAppsError(e);
      } finally { typing(false); }
      break;

    case "clear":
      chat.innerHTML = "";
      break;

    case "exit":
      // закрываем окно; при выходе Rust гасит llama-server, whisper и Silero
      reply("До свидания.", "ok");
      setTimeout(() => {
        getCurrentWindow()
          .close()
          .catch((e) => reply(`Не смог закрыться: ${e}`, "error"));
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
        reply("Спасибо — запомнил, в следующий раз сделаю без раздумий.", "ok");
      } else {
        reply("Нечего запоминать — оцените ответ кнопкой 👍 под сообщением.");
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
        reply("Отметил как ошибку. Напишите, как было надо правильно — и поставьте 👍 под новым ответом.", "", "Отметил как ошибку");
      } else {
        reply("Нечего оценивать — предыдущей команды не было.");
      }
      break;

    default:
      reply(intent.reply);
  }
}

// ── Обработка ввода ────────────────────────────────────
const ORDINALS: Record<string, number> = {
  "1": 0, "2": 1, "3": 2, "4": 3, "5": 4,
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
  if (!opts || idx < 0 || idx >= opts.length) return;
  const opt = opts[idx];
  typing(true);
  try {
    const msg = await invoke<string>("launch_app", { kind: opt.kind, path: opt.path, name: opt.name });
    reply(msg, "ok");
    logChat("artus", msg, true, `выбор ${idx + 1} из вариантов`);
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
    (o) => o.name.toLowerCase() === lower || o.name.toLowerCase().includes(lower),
  );
  if (chosen >= 0 && lower.length >= 3) {
    await launchOption(chosen);
    return true;
  }
  // не выбрал — сбрасываем контекст и обрабатываем как обычную команду
  pendingOptions = null;
  return false;
}

async function handleUserText(text: string): Promise<void> {
  text = text.trim();
  if (!text) return;
  addMsg("user", text);
  logChat("user", text, true);
  lastInteraction = null;
  lastInteractionForButtons = null;

  const lower = text.toLowerCase();
  if (/^(да|да, подтвержд|подтверждаю|давай|ок|ага)$/.test(lower) && pending) {
    resolveConfirm(true);
    return;
  }
  if (/^(нет|отмена|отмени|не надо|стоп)$/.test(lower) && pending) {
    resolveConfirm(false);
    return;
  }
  if (await handleOptionSelection(text)) {
    return;
  }

  // Матчеры модулей — ДО системных регулярок: пользовательские триггеры
  // («работа», «диктуй») главнее однословных захватов ядра.
  let intent = skills.skillMatch(text) ?? parse(text);
  if (intent.kind === "unknown") {
    // возможно, фразу набрали не в той раскладке — пробуем ещё раз
    const fixed = fixLayout(text);
    if (fixed) {
      const retry = skills.skillMatch(fixed) ?? parse(fixed);
      if (retry.kind !== "unknown") {
        intent = retry;
        addMsg("artus", `Понял как: «${fixed}»`, "progress");
      }
    }
  }
  let final = intent;
  // Память выученного: точное/нечёткое совпадение — исполняем без модели
  if (final.kind === "unknown") {
    const hit = await memoryLookup(text).catch(() => null);
    if (hit) {
      final = { kind: hit.kind as Intent["kind"], params: hit.params ?? {}, reply: "" };
      addMsg("artus", "Уже выучено — делаю как вы показали 👍", "progress");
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
  setStatus(settings.sttUrl ? "слушаю…" : "слушаю… (офлайн, нажмите ещё раз, чтобы отправить)");
  if (settings.sttUrl) {
    try {
      await mic.start(settings.micDevice || undefined);
    } catch {
      $("btnMic").classList.remove("recording");
      setState("idle");
      reply("Нет доступа к микрофону. Проверьте, что он включён, и выберите устройство в настройках (⚙).", "error");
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
      reply(`Локальное распознавание не запустилось: ${e}`, "error");
    }
  }
}

async function micStop(): Promise<void> {
  if (!$("btnMic").classList.contains("recording")) return;
  $("btnMic").classList.remove("recording");
  setStatus("распознаю речь…");
  setState("thinking");
  if (settings.sttUrl) {
    try {
      const text = await mic.stop();
      if (text) {
        handleUserTextQueued(text);
      } else {
        setState("idle");
        setStatus("готов");
        reply("Не расслышал. Попробуйте ещё раз.");
      }
    } catch (e) {
      setState("error", 2600);
      setStatus("готов");
      reply(`Ошибка распознавания: ${e}`, "error");
    }
  } else {
    try {
      const text = await invoke<string>("stt_press_stop");
      if (text) {
        handleUserTextQueued(text);
      } else {
        setState("idle");
        setStatus("готов");
        reply("Не расслышал. Зажмите 🎙 и говорите чуть дольше.", "error");
      }
    } catch (e) {
      setState("error", 2600);
      setStatus("готов");
      reply(`Ошибка распознавания: ${e}`, "error");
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
  // кнопка 🔊 циклично переключает режим озвучки
  settings.ttsMode = settings.ttsMode === "piper" ? "edge" : settings.ttsMode === "edge" ? "off" : "piper";
  saveSettings(settings);
  const btn = e.currentTarget as HTMLElement;
  btn.classList.toggle("active", settings.ttsMode !== "off");
  btn.title = `Озвучка: ${settings.ttsMode === "piper" ? "локальная" : settings.ttsMode === "edge" ? "Джарвис (онлайн)" : "выключена"}`;
  if (settings.ttsMode === "off") stopSpeaking();
});

/** Заполнить форму настроек текущими значениями. */
function fillSettingsForm(): void {
  $<HTMLInputElement>("setSttUrl").value = settings.sttUrl;
  $<HTMLInputElement>("setSttKey").value = settings.sttKey;
  $<HTMLInputElement>("setSerial").value = settings.phoneSerial;
  $<HTMLInputElement>("setCity").value = settings.city;
  $<HTMLSelectElement>("setTtsMode").value = settings.ttsMode;
  $<HTMLInputElement>("setWake").checked = settings.wakeMode;
  $<HTMLInputElement>("setBargeIn").checked = settings.bargeIn;
  $<HTMLInputElement>("setNightWhisper").checked = settings.nightWhisper;
  $<HTMLInputElement>("setNotifsSpeak").checked = settings.notifsSpeak;
  $<HTMLInputElement>("setMusicDir").value = settings.musicDir;
  $<HTMLInputElement>("setHaUrl").value = settings.haUrl;
  $<HTMLInputElement>("setHaToken").value = settings.haToken;
  $<HTMLSelectElement>("setSpeechRate").value = String(settings.speechRate);
  $<HTMLSelectElement>("setSpeechVolume").value = String(settings.speechVolume);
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
  void renderFacts();
  renderCommands();
  void renderRemote();
  void renderDocs();
  void skills.listTomlSkills().then((files) => {
    const ok = files.filter((f) => !f.error && !f.disabled).length;
    const bad = files.filter((f) => f.error).length;
    $("skillsStatus").textContent = files.length
      ? `Файлов навыков: ${files.length} (рабочих ${ok}${bad ? `, с ошибками ${bad}` : ""}).`
      : "Навыков нет — создайте пример.";
  });
}

// Настройки открываются отдельным окном («открой свои настройки» или ⚙)
$("btnSettings").addEventListener("click", () => {
  void invoke("open_settings").catch(() => {});
});

// В окне настроек панель видна сразу и заполнена текущими значениями;
// в окне справки — только её панель
if (IS_SETTINGS) {
  if (IS_HELP) {
    $<HTMLElement>("helpPanel").classList.remove("hidden");
  } else {
    settingsPanel.classList.remove("hidden");
    fillSettingsForm();
  }
}

const VOICE_LABELS: Record<string, string> = {
  "ru_RU-denis-medium": "Денис (мужской)",
  "ru_RU-dmitri-medium": "Дмитрий (мужской)",
  "ru_RU-irina-medium": "Ирина (женский)",
  "ru_RU-ruslan-medium": "Руслан (мужской)",
};

/** Заполнить список установленных голосов Piper в настройках. */
function fillPiperVoices(): Promise<void> {
  return invoke<string[]>("piper_voices")
    .then((voices) => {
      const sel = $<HTMLSelectElement>("setPiperVoice");
      const current = settings.piperVoice;
      sel.innerHTML = "";
      if (!voices.length) {
        sel.innerHTML = '<option value="">голоса не установлены</option>';
        return;
      }
      for (const v of voices) {
        const opt = document.createElement("option");
        opt.value = v;
        const base = v.replace(/\.onnx$/i, "");
        opt.textContent = VOICE_LABELS[base] ?? base;
        sel.appendChild(opt);
      }
      // выбранный голос мог быть удалён из папки — тогда не подставляем мёртвое значение
      sel.value = voices.includes(current) ? current : voices[0];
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
    opt.textContent = `${friendlyModelName(m.file)} — своя, ${m.size_mb} МБ`;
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
        ? `Нашёл ${customCount} сво${customCount === 1 ? "ю модель" : "и модели"} — в списке выбора.`
        : "Своих моделей в папке нет. Положите .gguf и нажмите ещё раз.",
      "ok",
    );
  });
});
$("setMemClear").addEventListener("click", () => {
  settingsPanel.classList.add("hidden");
  void memoryClear()
    .then(() => reply("Выученное забыл — начинаю с чистой памяти.", "ok"))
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
    ? `В постоянной памяти ${count} факт${count === 1 ? "" : count < 5 ? "а" : "ов"}.`
    : "Постоянная память пуста — скажите «запомни …».";
}
$("setFactsClear").addEventListener("click", () => {
  void invoke("facts_clear")
    .then(() => reply("Постоянную память очистил.", "ok"))
    .catch((e) => reply(String(e), "error"))
    .finally(() => void renderFacts());
});

/** Пользовательские команды: автозапуск и удаление. */
function renderCommands(): void {
  const box = $("cmdList");
  box.innerHTML = "";
  const list = skills.allCommands();
  if (!list.length) {
    box.textContent = "Команд пока нет.";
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
    startCb.title = "Выполнять при запуске АРТУСА";
    startCb.addEventListener("change", () => skills.setStartup(c.name, startCb.checked));
    startLabel.appendChild(startCb);
    startLabel.appendChild(document.createTextNode(" при старте"));
    const del = document.createElement("button");
    del.textContent = "✕";
    del.title = "Удалить команду";
    del.addEventListener("click", () => {
      skills.deleteCommand(c.name);
      renderCommands();
    });
    row.append(name, startLabel, del);
    box.appendChild(row);
  }
}

/** Пульт с телефона: статус и ссылка. */
async function renderRemote(): Promise<void> {
  try {
    const st = await invoke<{ running: boolean; url_with_token: string }>("remote_status");
    $("remoteStatus").textContent = st.running ? "Пульт работает." : "Пульт выключен.";
    $("remoteUrl").textContent = st.running && st.url_with_token ? `Ссылка для телефона: ${st.url_with_token}` : "";
  } catch {
    $("remoteStatus").textContent = "Пульт выключен.";
  }
}
$("setRemoteToggle").addEventListener("click", () => {
  void (async () => {
    const st = await invoke<{ running: boolean }>("remote_status").catch(() => ({ running: false }));
    if (st.running) {
      await invoke("remote_stop");
      reply("Пульт остановил.", "ok");
    } else {
      const res = await invoke<{ url_with_token: string }>("remote_start").catch((e) => {
        reply(`Пульт не запустился: ${e}`, "error");
        return null;
      });
      if (res?.url_with_token) {
        reply("Пульт запущен — ссылка в настройках, откройте её на телефоне.", "ok");
      }
    }
    await renderRemote();
  })();
});

/** Библиотека документов: статус, папка, переиндексация. */
async function renderDocs(): Promise<void> {
  try {
    const st = await invoke<{ files: number; chunks: number; dir: string }>("docs_status");
    $("docsStatusText").textContent = `${st.files} файлов, ${st.chunks} чанков.\n${st.dir}`;
  } catch {
    $("docsStatusText").textContent = "Библиотека не индексирована.";
  }
}
$("setDocsOpen").addEventListener("click", () => void invoke("docs_open_dir").catch(() => {}));
$("setDocsReindex").addEventListener("click", () => {
  void (async () => {
    try {
      await invoke("docs_index_clear");
      const res = await invoke<{ files: unknown[]; chunks: number }>("docs_reindex");
      reply(`Библиотека: ${res.files.length} файлов, ${res.chunks} чанков.`, "ok");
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
    .then((p) => reply(`Пример навыка создал: ${p}`, "ok"))
    .catch((e) => reply(String(e), "error"));
});
$("setSkillsReload").addEventListener("click", () => {
  void skills.reloadTomlSkills().then((r) => {
    $("skillsStatus").textContent = `Навыков подключено: ${r.ok}${r.errors.length ? `, ошибок: ${r.errors.length}` : ""}`;
    reply(`Навыки перечитал: рабочих ${r.ok}${r.errors.length ? `, с ошибками ${r.errors.length}` : ""}.`, "ok");
  });
});
$("setRescan").addEventListener("click", () => {
  settingsPanel.classList.add("hidden");
  typing(true);
  invoke<unknown[]>("scan_apps")
    .then((apps) => reply(`Пересканировал: ${apps.length} программ.`, "ok"))
    .catch((e) => handleAppsError(e))
    .finally(() => typing(false));
});
$<HTMLInputElement>("setScan").addEventListener("change", (e) => {
  const allowed = (e.currentTarget as HTMLInputElement).checked;
  void invoke("set_apps_permission", { allowed })
    .then((apps) => {
      reply(
        allowed
          ? `Сканирование разрешено. Собрал индекс: ${apps} программ.`
          : "Сканирование программ отключено.",
      );
    })
    .catch((err) => reply(String(err), "error"));
});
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
        llmProgress(`Скачиваю модель распознавания (${sttModel})… 0%`);
        const off = await listen<{ id: string; percent: number }>("stt-dl", (e) => {
          if (e.payload.id === sttModel) {
            llmProgress(`Скачиваю модель распознавания (${sttModel})… ${e.payload.percent}%`);
          }
        });
        try {
          await invoke("stt_download_model", { id: sttModel });
          llmProgressDone();
          reply(`Модель распознавания «${sttModel}» скачана.`, "ok");
        } finally {
          off();
        }
      }
    } catch (e) {
      llmProgressDone();
      reply(`Не смог скачать модель распознавания: ${e}. Оставил прежнюю.`, "error");
    }
    settings = {
      sttUrl: $<HTMLInputElement>("setSttUrl").value.trim(),
      sttKey: $<HTMLInputElement>("setSttKey").value.trim(),
      phoneSerial: $<HTMLInputElement>("setSerial").value.trim(),
      city: $<HTMLInputElement>("setCity").value.trim(),
      ttsMode: $<HTMLSelectElement>("setTtsMode").value as Settings["ttsMode"],
      speechRate: Number($<HTMLSelectElement>("setSpeechRate").value) || 1,
      speechVolume: Number($<HTMLSelectElement>("setSpeechVolume").value ?? 1) || 1,
      speechVolumeMigrated: true,
      micDevice: $<HTMLSelectElement>("setMic").value,
      tts: true,
      neuralTts: true,
      piperVoice: $<HTMLSelectElement>("setPiperVoice").value || settings.piperVoice,
      wakeMode: $<HTMLInputElement>("setWake").checked,
      bargeIn: $<HTMLInputElement>("setBargeIn").checked,
      nightWhisper: $<HTMLInputElement>("setNightWhisper").checked,
      notifsSpeak: $<HTMLInputElement>("setNotifsSpeak").checked,
      musicDir: $<HTMLInputElement>("setMusicDir").value.trim(),
      haUrl: $<HTMLInputElement>("setHaUrl").value.trim(),
      haToken: $<HTMLInputElement>("setHaToken").value.trim(),
      answerLang: settings.answerLang,
      uiLang: settings.uiLang,
      llmMode: $<HTMLSelectElement>("setLlmMode").value as Settings["llmMode"],
      llmEngine: $<HTMLSelectElement>("setLlmEngine").value as Settings["llmEngine"],
      llmModel: $<HTMLSelectElement>("setLlmModel").value,
      sttModel,
      sttGpu,
      sileroVoice: $<HTMLSelectElement>("setSileroVoice").value || "baya",
    };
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
    reply("Настройки сохранены.");
    applySettingsSideEffects();
  })();
});

/** Побочные эффекты применённых настроек: движок умного режима, wake word,
 *  перебивание голосом. Выполняется в ГЛАВНОМ окне (у окна настроек после
 *  закрытия нет голоса). */
function applySettingsSideEffects(): void {
  void invoke("stt_set_barge", { enabled: settings.bargeIn }).catch(() => {});
  // При включении умного режима сразу готовим движок (докачиваем, если нужно)
  if (settings.llmMode === "on" && !settingsPanelWasLlmOn) {
    typing(true);
    void ensureLlmReady(settings.llmModel, settings.llmEngine, llmProgress)
      .then(() => {
        llmProgressDone();
        reply("Умный режим готов: движок и модель на месте, всё работает офлайн.", "ok");
      })
      .catch((e) => {
        llmProgressDone();
        reply(String(e), "error");
      })
      .finally(() => typing(false));
  }
  settingsPanelWasLlmOn = settings.llmMode === "on";
  // wake word поднимется заново с новой моделью/движком
  if (settings.wakeMode) {
    void invoke("stt_stop").catch(() => {});
    void invoke("stt_start", {
      device: settings.micDevice || null,
      model: settings.sttModel,
      gpu: settings.sttGpu,
    }).catch(() => {});
  }
}

// ── Голосовая активация (wake word «Артус») ──────────────────────────────
$<HTMLInputElement>("setWake").addEventListener("change", (e) => {
  const on = (e.currentTarget as HTMLInputElement).checked;
  settings.wakeMode = on;
  saveSettings(settings);
  if (on) {
    typing(true);
    void invoke("stt_start", {
      device: settings.micDevice || null,
      model: settings.sttModel,
      gpu: settings.sttGpu,
    })
      .then(() => reply("Слушаю по имени. Скажите: «Артус, который час» — и не трогайте клавиатуру.", "ok"))
      .catch((err) => {
        reply(String(err), "error");
        settings.wakeMode = false;
        saveSettings(settings);
        $<HTMLInputElement>("setWake").checked = false;
      })
      .finally(() => typing(false));
  } else {
    void invoke("stt_stop").catch(() => {});
    reply("Голосовая активация выключена.");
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
      // голосовое подтверждение активации; после озвучки возвращаем «слушаю»
      // (speak на время реплики глушит микрофон — антиэхо)
      void speak("Слушаю").then(() => setState("listening", 10000));
    } else if (p.type === "bargein") {
      // перебивание: пользователь заговорил громче озвучки — замолкаем
      // и дослушиваем команду (wake-движок уже в режиме «команда»)
      logChat("artus", "Перебивание: услышала громкую речь во время ответа — замолкаю и слушаю", true, "stt:bargein");
      stopSpeaking();
      setState("listening", 10000);
    } else if (p.type === "command" && p.text) {
      handleUserTextQueued(p.text);
    } else if (p.type === "muted") {
      reply(p.muted ? "Прослушивание приостановлено. Ctrl+Alt+M — продолжить." : "Снова слушаю по имени.");
    } else if (p.type === "error") {
      reply(`Голосовая активация: ${p.message ?? "ошибка"}`, "error");
      settings.wakeMode = false;
      saveSettings(settings);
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
    reply("Настройки сохранены.", "ok");
  });
}
$("confirmYes").addEventListener("click", () => resolveConfirm(true));
$("confirmNo").addEventListener("click", () => resolveConfirm(false));

// Разрешение на сканирование программ
$("permAllow").addEventListener("click", () => {
  hidePermissionDialog();
  void invoke("set_apps_permission", { allowed: true }).then((apps) => {
    reply(`Принято. Собрал индекс: ${apps} программ — теперь я могу запускать их по названию.`, "ok");
  }).catch((e) => reply(String(e), "error"));
});
$("permDeny").addEventListener("click", () => {
  hidePermissionDialog();
  void invoke("set_apps_permission", { allowed: false }).catch(() => {});
  reply("Хорошо, ограничусь системными программами. Разрешение можно дать позже в настройках (⚙).");
});

// Подсказки-чипы
const suggestions = [
  "что ты умеешь", "запусти стим", "который час", "статус системы", "статус телефона",
  "скриншот", "погода", "напомни через 5 минут перерыв", "процессы",
];
const sugg = $("suggestions");
for (const s of suggestions) {
  const b = document.createElement("button");
  b.textContent = s;
  b.addEventListener("click", () => handleUserTextQueued(s));
  sugg.appendChild(b);
}

// Напоминания: озвучивает и показывает только главное окно
// (setReminderHandler сам игнорирует окно настроек, но и не регистрируем зря)
if (!IS_SETTINGS) {
  setReminderHandler((text) => {
    addMsg("artus", text, "ok");
    speak(text, true);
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
  // команды с автозапуском (этап 8) — чуть позже старта, когда всё поднялось
  setTimeout(() => skills.runStartupCommands((i) => execute(i)), 4000);
}

applyStaticI18n(); // этап 33: статические подписи ⚙ на языке интерфейса

if (!IS_SETTINGS) {
  // Приветствие по времени суток (и голосом, если озвучка включена) — этап 33: L()
  const hour = new Date().getHours();
  const hello = getLang() === "en"
    ? (hour >= 5 && hour < 12 ? "Good morning" :
       hour >= 12 && hour < 17 ? "Good afternoon" :
       hour >= 17 && hour < 22 ? "Good evening" : "Good night")
    : (hour >= 5 && hour < 12 ? "Доброе утро" :
       hour >= 12 && hour < 17 ? "Добрый день" :
       hour >= 17 && hour < 22 ? "Добрый вечер" : "Доброй ночи");
  if (getLang() === "en") {
    addMsg("artus", `${hello}. The chat is hidden — say «show the chat». Voice control: «Artus, …» or Ctrl+Alt+D.`);
    setTimeout(() => void speak(`${hello}. All systems are up.`), 2500);
  } else {
    addMsg("artus", `${hello}. Чат скрыт — скажите «покажи свой чат». Управление голосом: «Артус, …» или Ctrl+Alt+D.`);
    // даём движкам озвучки пару секунд подняться (Silero стартует дольше всех)
    setTimeout(() => void speak(`${hello}. Все системы в норме.`), 2500);
  }
  void checkPermissionOnBoot();

  // Wake word включён в прошлый раз — поднимаем прослушивание сразу
  void invoke("stt_set_barge", { enabled: settings.bargeIn }).catch(() => {});
  if (settings.wakeMode) {
    void invoke("stt_start", {
      device: settings.micDevice || null,
      model: settings.sttModel,
      gpu: settings.sttGpu,
    }).catch((e) => {
      reply(`Голосовая активация не запустилась: ${e}`, "error");
      settings.wakeMode = false;
      saveSettings(settings);
    });
  }

  // стартуем в режиме оверлея: чат скрыт, клики проходят сквозь окно
  void applyChatVisible();
}
