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
  // cap 200: старые вытесняются
  const arr = [...seen];
  if (arr.length > 200) arr.splice(0, arr.length - 200);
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
      ctx.logChat("artus", `Уведомления: нет доступа (${e})`, false, "notifs:denied");
    }
    return;
  }
  for (const it of items) {
    if (seen.has(it.id)) continue;
    addSeen(it.id);
    const detail = `${it.app}: ${it.title}${it.body && it.body !== it.title ? ` — ${it.body}` : ""}`;
    if (!ctx.settings.notifsSpeak) continue; // «не беспокоить»: только журнал
    ctx.logChat("artus", `Зачитано уведомление: ${detail}`.slice(0, 250), true, "notifs:auto");
    const spoken = `Уведомление от ${it.app}. ${it.title || ""}. ${it.body || ""}`.replace(/\s+/g, " ").trim();
    void speak(spoken.slice(0, 300), true);
  }
}

function startPolling(): void {
  if (!IS_OWNER || pollTimer !== null) return;
  pollTimer = window.setInterval(poll, POLL_MS);
  void poll();
}

const skill: Skill = {
  id: "notifs",
  name: "Уведомления Windows",
  desc: "«прочитай уведомления», «читай уведомления», «не беспокоить»",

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
    if (/^(stop (reading|announcing) notifications|do ?n'?t disturb|don'?t disturb|stop notifying me)$/.test(t)) {
      return { kind: "notifsMode", params: { on: false }, reply: "" };
    }
    if (/^(не читай уведомления|не озвучивай уведомления|выключи уведомления|не беспокои[а-яё]*|хватит уведомлений)$/.test(t)) {
      return { kind: "notifsMode", params: { on: false }, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "notifsRead {}", desc: "показать текущие уведомления Windows" },
    { sig: "notifsMode {on}", desc: 'включить/выключить озвучку новых уведомлений: on — true|false ("не беспокоить")' },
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
          ctx.logChat("artus", `Уведомления: нет доступа (${e})`, false, "notifs:denied");
          ctx.reply(String(e), "error");
          return true;
        }
        ctx.typing(false);
        ctx.logChat(
          "artus",
          `Уведомления: прочитано ${items.length}${items.length ? `, приложения: ${[...new Set(items.map((i) => i.app))].slice(0, 5).join(", ")}` : ""}`,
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
        ctx.logChat("artus", on ? "Озвучка уведомлений включена" : "Режим «не беспокоить»: новые уведомления не озвучиваются", true, "notifs:mode");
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
        ctx.logChat("artus", `Уведомления: при старте помечено ${items.length} как прочитанные`, true, "notifs:read");
      })
      .catch(() => {});
    if (ctx.settings.notifsSpeak) startPolling();
  },
};

registerSkill(skill);
