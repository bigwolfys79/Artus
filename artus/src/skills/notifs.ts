/**
 * Этап 16: уведомления Windows — «прочитай уведомления», «читай уведомления»,
 * «не беспокоить». Rust notifs.rs читает UserNotificationListener (WinRT,
 * офлайн); скилл показывает список, озвучивает новые (опрос 20 с, дедуп по id)
 * и хранит режим в настройках. «Не беспокоить» = тот же флаг выключен:
 * новые уведомления не озвучиваются, но в журнал пишутся всегда.
 * Максимальное логирование: notifs:read / notifs:auto / notifs:mode /
 * notifs:denied (с инструкцией).
 */

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Intent } from "../brain";
import { saveSettings } from "../settings";
import { L } from "../i18n";
import { speak } from "../tts";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface NotifItem { id: number; app: string; time: string; title: string; body: string }

const SEEN_KEY = "artus.notifs.seen";
const POLL_MS = 20_000;

/** Тикать и озвучивать должен только главный окно (как reminders.ts). */
const IS_OWNER =
  getCurrentWindow().label !== "settings" &&
  getCurrentWindow().label !== "help" &&
  location.hash !== "#settings";

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// ── Дедуп по id: переживает перезапуск, чтобы старое не зачитывалось заново ──
function loadSeen(): Set<number> {
  try {
    return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]") as number[]);
  } catch {
    return new Set();
  }
}

const seen = loadSeen();

function addSeen(id: number): void {
  seen.add(id);
  // cap 200: старые вытесняются (и из Set в памяти — он жил весь сеанс)
  const arr = [...seen];
  if (arr.length > 200) {
    const drop = arr.splice(0, arr.length - 200);
    for (const d of drop) seen.delete(d);
  }
  localStorage.setItem(SEEN_KEY, JSON.stringify(arr));
}

let ctxRef: SkillContext | null = null;
let pollTimer: number | null = null;
let deniedLogged = false;

/** Опрос: новые уведомления → журнал всегда, озвучка если режим включён. */
async function poll(): Promise<void> {
  const ctx = ctxRef;
  if (!ctx) return;
  let items: NotifItem[];
  try {
    items = await invoke<NotifItem[]>("notifications_list");
  } catch (e) {
    if (!deniedLogged) {
      deniedLogged = true;
      ctx.logChat("artus", L(`Уведомления: нет доступа (${e})`, `Notifications: no access (${e})`), false, "notifs:denied");
    }
    return;
  }
  for (const it of items) {
    if (seen.has(it.id)) continue;
    addSeen(it.id);
    const detail = `${it.app}: ${it.title}${it.body && it.body !== it.title ? ` — ${it.body}` : ""}`;
    // журнал — ДО проверки «не беспокоить»: режим обещает «в журнал пишу»,
    // а log после continue означал, что DND-уведомления в журнал не попадали
    ctx.logChat("artus", L(`Уведомление: ${detail}`, `Notification: ${detail}`).slice(0, 250), true, "notifs:auto");
    if (!ctx.settings.notifsSpeak) continue; // «не беспокоить»: без озвучки
    const spoken = L(
      `Уведомление от ${it.app}. ${it.title || ""}. ${it.body || ""}`,
      `Notification from ${it.app}. ${it.title || ""}. ${it.body || ""}`,
    ).replace(/\s+/g, " ").trim();
    void speak(spoken.slice(0, 300), true);
  }
}

function startPolling(): void {
  if (!IS_OWNER || pollTimer !== null) return;
  pollTimer = window.setInterval(poll, POLL_MS);
  void poll();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "notifs",
  get name() { return L("Уведомления Windows", "Windows notifications"); },
  get desc() {
    return L(
      "«прочитай уведомления», «читай уведомления», «не беспокоить»",
      "«read my notifications», «announce notifications», «do not disturb»",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    // «прочитаю/прочитала» — шёпот whisper тоже принимаем ([а-яё]*, не \w!)
    if (/^(прочита[а-яё]*|покажи|какие)( у меня)? уведомления( есть)?$/.test(t) || /^что в уведомлениях$/.test(t)) {
      return { kind: "notifsRead", params: {}, reply: "" };
    }
    if (/^(читай уведомления|озвучивай уведомления|включи уведомления)$/.test(t)) {
      return { kind: "notifsMode", params: { on: true }, reply: "" };
    }
    // английские команды (этап 33)
    if (/^(read( out)?( my)? notifications|what notifications( do i have)?|show (my )?notifications)$/.test(t)) {
      return { kind: "notifsRead", params: {}, reply: "" };
    }
    if (/^(announce|read out) (new )?notifications$/.test(t)) {
      return { kind: "notifsMode", params: { on: true }, reply: "" };
    }
    // «do not disturb» тоже валидная форма — было только «don't» (нашёл тест)
    if (/^(stop (reading|announcing) notifications|(?:do ?n(?:o|')?t|don'?t) disturb|stop notifying me)$/.test(t)) {
      return { kind: "notifsMode", params: { on: false }, reply: "" };
    }
    // фикс основы: «не беспокой» (было «беспокои» — ловилось только «не беспокоить»)
    if (/^(не читай уведомления|не озвучивай уведомления|выключи уведомления|не беспоко[ий][а-яё]*|хватит уведомлений)$/.test(t)) {
      return { kind: "notifsMode", params: { on: false }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "notifsRead {}",
      get desc() { return L("показать текущие уведомления Windows", "show current Windows notifications"); },
    },
    {
      sig: "notifsMode {on}",
      get desc() {
        return L(
          'включить/выключить озвучку новых уведомлений: on — true|false ("не беспокоить")',
          'toggle announcing of new notifications: on — true|false ("do not disturb")',
        );
      },
    },
  ],
  kinds: ["notifsRead", "notifsMode"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "notifsRead": {
        ctx.typing(true);
        let items: NotifItem[];
        try {
          items = await invoke<NotifItem[]>("notifications_list");
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Уведомления: нет доступа (${e})`, `Notifications: no access (${e})`), false, "notifs:denied");
          ctx.reply(String(e), "error");
          return true;
        }
        ctx.typing(false);
        ctx.logChat(
          "artus",
          L(
            `Уведомления: прочитано ${items.length}${items.length ? `, приложения: ${[...new Set(items.map((i) => i.app))].slice(0, 5).join(", ")}` : ""}`,
            `Notifications: read ${items.length}${items.length ? `, apps: ${[...new Set(items.map((i) => i.app))].slice(0, 5).join(", ")}` : ""}`,
          ),
          true,
          "notifs:read",
        );
        if (!items.length) {
          ctx.reply(L("Уведомлений сейчас нет.", "No notifications right now."), "ok", L("Уведомлений нет", "No notifications"));
          return true;
        }
        const lines = items.slice(0, 10).map((i) =>
          `• [${i.app}] ${i.time} — ${i.title}${i.body && i.body !== i.title ? ` — ${i.body}` : ""}`,
        );
        ctx.addMsg("artus", `${L("Уведомления", "Notifications")} (${items.length}):\n${lines.join("\n")}`, "ok");
        const top = items[0];
        const spoken = `${items.length} ${L("уведомлений", "notifications")}. ${L("Свежее от", "Latest from")} ${top.app}: ${top.title || top.body}`.slice(0, 250);
        ctx.reply("", "ok", spoken);
        for (const it of items) addSeen(it.id);
        return true;
      }

      case "notifsMode": {
        const on = Boolean(intent.params.on);
        ctx.settings.notifsSpeak = on;
        saveSettings(ctx.settings);
        ctx.logChat(
          "artus",
          on
            ? L("Озвучка уведомлений включена", "Notification announcing enabled")
            : L("Режим «не беспокоить»: новые уведомления не озвучиваются", "Do-not-disturb: new notifications are not announced"),
          true,
          "notifs:mode",
        );
        if (on) startPolling();
        ctx.reply(
          on
            ? L("Буду озвучивать новые уведомления.", "I will announce new notifications.")
            : L("Хорошо, не беспокою. Уведомления по-прежнему пишу в журнал.", "Fine, do-not-disturb. Notifications are still written to the journal."),
          "ok",
          on ? L("Буду озвучивать новые уведомления", "I will announce new notifications") : L("Не беспокою", "Do not disturb"),
        );
        return true;
      }

      default:
        return false;
    }
  },

  init(ctx: SkillContext): void {
    ctxRef = ctx;
    if (!IS_OWNER) return;
    // помечаем текущие как прочитанные молча: старое не зачитывается заново
    void invoke<NotifItem[]>("notifications_list")
      .then((items) => {
        for (const it of items) addSeen(it.id);
        ctx.logChat("artus", L(`Уведомления: при старте помечено ${items.length} как прочитанные`, `Notifications: marked ${items.length} as read at startup`), true, "notifs:read");
      })
      .catch(() => {});
    if (ctx.settings.notifsSpeak) startPolling();
  },
};

registerSkill(skill);
