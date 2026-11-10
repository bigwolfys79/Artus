/**
 * Этап 13: будильники, повторяющиеся напоминания и рутины по времени.
 * «разбуди в 7:30», «напоминай пить воду каждый час», «каждый день в 9:00 — работа»
 * (рутина ссылается на пользовательскую команду из этапа 8).
 * Переживают перезапуск (localStorage), проверка раз в 20 секунд.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { speak } from "../tts";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import { runCommandByName } from "./userCommands";

interface Alarm { h: number; m: number; text: string; enabled: boolean }
interface Routine { h: number; m: number; command: string; lastRun: number }

const ALARM_KEY = "artus.alarms";
const ROUTINE_KEY = "artus.routines";

function loadAlarms(): Alarm[] {
  try { return JSON.parse(localStorage.getItem(ALARM_KEY) ?? "[]") as Alarm[]; } catch { return []; }
}
function saveAlarms(a: Alarm[]): void { localStorage.setItem(ALARM_KEY, JSON.stringify(a)); }
function loadRoutines(): Routine[] {
  try { return JSON.parse(localStorage.getItem(ROUTINE_KEY) ?? "[]") as Routine[]; } catch { return []; }
}
function saveRoutines(r: Routine[]): void { localStorage.setItem(ROUTINE_KEY, JSON.stringify(r)); }

const REPEAT_KEY = "artus.repeatReminders";
interface RepeatReminder { everyMs: number; text: string; nextAt: number }
function loadRepeats(): RepeatReminder[] {
  try { return JSON.parse(localStorage.getItem(REPEAT_KEY) ?? "[]") as RepeatReminder[]; } catch { return []; }
}
function saveRepeats(r: RepeatReminder[]): void { localStorage.setItem(REPEAT_KEY, JSON.stringify(r)); }

let ctxRef: SkillContext | null = null;
let tickTimer: number | null = null;
let lastMinuteChecked = -1;

function hhmm(h: number, m: number): string {
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function tick(): void {
  const now = new Date();
  const minute = now.getHours() * 60 + now.getMinutes();
  if (minute === lastMinuteChecked) return;
  lastMinuteChecked = minute;
  const ctx = ctxRef;
  if (!ctx) return;

  // будильники: срабатывают в свою минуту. Равенство хрупко: троттлинг
  // таймеров свёрнутого WebView пропускал минуты — будильник молчал навсегда.
  // Условие «пришло время И ещё не звонил сегодня» — надёжно при любом тике.
  const today = now.toDateString();
  let alarms = loadAlarms();
  let changed = false;
  for (const a of alarms) {
    if (!a.enabled) continue;
    if (a.h * 60 + a.m > minute) continue;
    const firedKey = `artus.alarm.fired.${a.h}.${a.m}.${today}`;
    if (sessionStorage.getItem(firedKey)) continue;
    sessionStorage.setItem(firedKey, "1");
    const msg = L(
      `⏰ Будильник ${hhmm(a.h, a.m)}: ${a.text || "подъём!"}`,
      `⏰ Alarm ${hhmm(a.h, a.m)}: ${a.text || "time to get up!"}`,
    );
    ctx.addMsg("artus", msg, "ok");
    speak(msg, true);
    void invoke("notify", { title: L("АРТУС · будильник", "ARTUS · alarm"), body: a.text || L("Подъём!", "Time to get up!") }).catch(() => {});
    a.enabled = false; // одноразовый: прозвенел — выключился
    changed = true;
  }
  if (changed) saveAlarms(alarms);

  // повторяющиеся напоминания
  const nowMs = Date.now();
  let repeats = loadRepeats();
  let rchanged = false;
  for (const r of repeats) {
    if (r.nextAt > nowMs) continue;
    const msg = `⏰ ${r.text}`;
    ctx.addMsg("artus", msg, "ok");
    speak(msg, true);
    void invoke("notify", { title: L("АРТУС · напоминание", "ARTUS · reminder"), body: r.text }).catch(() => {});
    while (r.nextAt <= nowMs) r.nextAt += r.everyMs;
    rchanged = true;
  }
  if (rchanged) saveRepeats(repeats);

  // рутины: команда пользователя в заданное время, раз в сутки
  let routines = loadRoutines();
  let ch2 = false;
  for (const rt of routines) {
    if (rt.h * 60 + rt.m !== minute) continue;
    if (nowMs - rt.lastRun < 20 * 3600_000) continue;
    const intent = runCommandByName(rt.command);
    if (intent) {
      ctx.addMsg("artus", L(`⏰ Рутина «${rt.command}» — запускаю.`, `⏰ Routine «${rt.command}» — running it.`), "ok");
      void ctx.runIntent(intent);
    } else {
      ctx.addMsg("artus", L(`Рутина «${rt.command}»: команда не найдена — удалите её.`, `Routine «${rt.command}»: command not found — please delete it.`), "error");
    }
    rt.lastRun = nowMs;
    ch2 = true;
  }
  if (ch2) saveRoutines(routines);
}

function parseHm(h: string, m: string): { h: number; m: number } | null {
  const H = parseInt(h, 10);
  const M = parseInt(m, 10);
  if (Number.isNaN(H) || Number.isNaN(M) || H > 23 || M > 59) return null;
  return { h: H, m: M };
}

function parseDuration(text: string): number | null {
  // число/слово опциональны: «каждый час» приходит как голое «час»
  const m = text.match(/(\d+|[а-яё ]+?)?\s*(минут\w*|час\w*)/i);
  if (!m || !m[2]) return null;
  const unit = m[2].toLowerCase();
  const s = (m[1] ?? "").trim();
  let n = 0;
  const RU: Record<string, number> = { "пять": 5, "десять": 10, "пятнадцать": 15, "двадцать": 20, "тридцать": 30 };
  if (/^\d+$/.test(s)) n = parseInt(s, 10);
  else if (RU[s]) n = RU[s];
  // «полчаса»: пол + часа
  else if (/пол/.test(s) && unit.startsWith("час")) n = 30;
  // «каждый час» без числа — ровно один час (нашёл тест: «напоминай пить воду каждый час»)
  else if (unit.startsWith("час")) n = 1;
  if (!n) return null;
  return unit.startsWith("час") ? n * 3600_000 : n * 60_000;
}

/** Снимок расписания — для сводки (этап 14). Только чтение, ничего не меняет. */
export interface ScheduleSnapshot {
  alarms: { h: number; m: number; text: string }[];
  routines: { h: number; m: number; command: string }[];
  repeats: { everyMs: number; text: string; nextAt: number }[];
}

export function todaySchedule(): ScheduleSnapshot {
  return {
    alarms: loadAlarms()
      .filter((a) => a.enabled)
      .map(({ h, m, text }) => ({ h, m, text })),
    routines: loadRoutines().map(({ h, m, command }) => ({ h, m, command })),
    repeats: loadRepeats().map(({ everyMs, text, nextAt }) => ({ everyMs, text, nextAt })),
  };
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "alarms",
  get name() { return L("Будильники и рутины", "Alarms and routines"); },
  get desc() {
    return L(
      "«разбуди в 7:30», «напоминай каждый час», «каждый день в 9:00 — работа»",
      "«wake me at 7:30», «remind me every hour», «every day at 9:00 — work»",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е");
    let m = t.match(/^(?:сделай |поставь |добавь |установи )?(?:разбуди(?: меня)?|будильник)(?:\s+(?:в|на))?\s+(\d{1,2})[:.](\d{2})(?:\s+(.*))?$/);
    if (m) {
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "alarm", params: { h: hm.h, m: hm.m, text: (m[3] ?? "").trim() }, reply: "" };
    }
    if (/^(мои будильники|список будильников|какие будильники)$/.test(t)) {
      return { kind: "myAlarms", params: {}, reply: "" };
    }
    m = t.match(/^(?:отмени|убери|выключи|сними)\s+будильник(?:\s+(?:в|на))?\s+(\d{1,2})[:.](\d{2})$/);
    if (m) {
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "delAlarm", params: { h: hm.h, m: hm.m }, reply: "" };
    }
    // повторяющееся напоминание: «напоминай пить воду каждый час» (любая форма
    // «кажд*» — было только «каждые», «каждый час» не срабатывал; нашёл тест)
    m = t.match(/^(?:напоминай|повторяй)\s+(.+?)\s+кажд[а-яё]*\s+(.+)$/);
    if (m) {
      const d = parseDuration(m[2]);
      if (d) return { kind: "repeatReminder", params: { every: d, text: m[1] }, reply: "" };
    }
    // рутина: «каждый день в 9:00 — работа»
    m = t.match(/^каждый день в (\d{1,2})[:.](\d{2})\s*(?:—|–|-|:)?\s*(.+)$/);
    if (m) {
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "routine", params: { h: hm.h, m: hm.m, command: m[3].trim() }, reply: "" };
    }
    if (/^(мои рутины|список рутин|какие рутины)$/.test(t)) {
      return { kind: "myRoutines", params: {}, reply: "" };
    }
    m = t.match(/^удали рутину\s+(.+)$/);
    if (m) return { kind: "delRoutine", params: { command: m[1].trim() }, reply: "" };
    // английские команды (этап 33)
    m = t.match(/^wake me( up)?(?: at| by)? (\d{1,2})[:.](\d{2})(?:\s+(.*))?$/);
    if (m) {
      const hm = parseHm(m[2], m[3]);
      if (hm) return { kind: "alarm", params: { h: hm.h, m: hm.m, text: (m[4] ?? "").trim() }, reply: "" };
    }
    m = t.match(/^(?:set|add)(?:\s+an)?\s+alarm(?:\s+(?:for|at|on))?\s+(\d{1,2})[:.](\d{2})(?:\s+(.*))?$/);
    if (m) {
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "alarm", params: { h: hm.h, m: hm.m, text: (m[3] ?? "").trim() }, reply: "" };
    }
    if (/^(my alarms|list alarms|what alarms( do i have)?)$/.test(t)) {
      return { kind: "myAlarms", params: {}, reply: "" };
    }
    m = t.match(/^(?:cancel|remove|delete) (?:the )?(?:alarm|wake-?up)(?: at)? (\d{1,2})[:.](\d{2})$/);
    if (m) {
      // фикс: у регэкспа две группы (час, минуты) — было m[2], m[3], и en-отмена
      // будильника не срабатывала никогда (нашёл тест)
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "delAlarm", params: { h: hm.h, m: hm.m }, reply: "" };
    }
    m = t.match(/^(?:remind me to |keep )?(?:reminding me )?(.+?) every (\d+ |a |an )?(minutes?|hours?)(?: starting now)?$/);
    if (m) {
      const n = m[2].trim() === "a" || m[2].trim() === "an" || m[2] === "" ? 1 : parseInt(m[2], 10);
      if (n > 0) {
        const every = (m[3].startsWith("hour") ? n * 3600_000 : n * 60_000);
        return { kind: "repeatReminder", params: { every, text: m[1] }, reply: "" };
      }
    }
    m = t.match(/^every day at (\d{1,2})[:.](\d{2})\s*(?:—|–|-|:)?\s*(.+)$/);
    if (m) {
      const hm = parseHm(m[1], m[2]);
      if (hm) return { kind: "routine", params: { h: hm.h, m: hm.m, command: m[3].trim() }, reply: "" };
    }
    if (/^(my routines|list routines)$/.test(t)) {
      return { kind: "myRoutines", params: {}, reply: "" };
    }
    m = t.match(/^delete (?:the )?routine (.+)$/);
    if (m) return { kind: "delRoutine", params: { command: m[1].trim() }, reply: "" };
    return null;
  },

  tools: [
    {
      sig: "alarm {at, text}",
      get desc() {
        return L(
          "будильник на сегодня: at — «HH:MM», text — подпись (опционально)",
          "alarm for today: at — «HH:MM», text — label (optional)",
        );
      },
    },
    { sig: "myAlarms {}", get desc() { return L("показать будильники", "show alarms"); } },
    { sig: "delAlarm {at}", get desc() { return L("отменить будильник; at — «HH:MM»", "cancel an alarm; at — «HH:MM»"); } },
    {
      sig: "routine {time, command}",
      get desc() {
        return L(
          "рутина: каждый день в time («HH:MM») выполнять сохранённую команду пользователя по имени command",
          "routine: every day at time («HH:MM») run the user's saved command named command",
        );
      },
    },
  ],
  kinds: ["alarm", "myAlarms", "delAlarm", "routine", "myRoutines", "delRoutine", "repeatReminder"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "alarm": {
        const h = Number(intent.params.h);
        const m = Number(intent.params.m);
        const text = String(intent.params.text ?? "");
        const list = loadAlarms();
        list.push({ h, m, text, enabled: true });
        saveAlarms(list);
        ctx.reply(
          L(
            `Будильник на ${hhmm(h, m)} поставил${text ? `: ${text}` : ""}.`,
            `Alarm set for ${hhmm(h, m)}${text ? `: ${text}` : ""}.`,
          ),
          "ok",
          L(`Будильник на ${hhmm(h, m)}`, `Alarm at ${hhmm(h, m)}`),
        );
        return true;
      }
      case "myAlarms": {
        const list = loadAlarms().filter((a) => a.enabled);
        ctx.addMsg(
          "artus",
          list.length
            ? L(
                `Будильники:\n${list.map((a) => `• ${hhmm(a.h, a.m)}${a.text ? ` — ${a.text}` : ""}`).join("\n")}`,
                `Alarms:\n${list.map((a) => `• ${hhmm(a.h, a.m)}${a.text ? ` — ${a.text}` : ""}`).join("\n")}`,
              )
            : L("Будильников нет. Скажите «разбуди в 7:30».", "No alarms. Say «wake me at 7:30»."),
          "ok",
        );
        ctx.reply("", "ok", L(`Активных будильников: ${list.length}`, `Active alarms: ${list.length}`));
        return true;
      }
      case "delAlarm": {
        const h = Number(intent.params.h);
        const m = Number(intent.params.m);
        const list = loadAlarms().filter((a) => !(a.h === h && a.m === m && a.enabled));
        saveAlarms(list);
        ctx.reply(L(`Будильник на ${hhmm(h, m)} отменил.`, `Alarm at ${hhmm(h, m)} cancelled.`), "ok", L("Будильник отменил", "Alarm cancelled"));
        return true;
      }
      case "repeatReminder": {
        const every = Number(intent.params.every);
        const text = String(intent.params.text ?? L("Напоминание", "Reminder"));
        if (every > 0) {
          const repeats = loadRepeats();
          repeats.push({ everyMs: every, text, nextAt: Date.now() + every });
          saveRepeats(repeats);
          const min = Math.round(every / 60000);
          ctx.reply(
            L(`Буду напоминать «${text}» каждые ${min} мин.`, `I will remind you about «${text}» every ${min} min.`),
            "ok",
            L(`Буду напоминать каждые ${min} минут`, `Reminding every ${min} minutes`),
          );
          return true;
        }
        return false;
      }
      case "routine": {
        const h = Number(intent.params.h);
        const m = Number(intent.params.m);
        const command = String(intent.params.command ?? "").trim();
        if (!runCommandByName(command)) {
          ctx.reply(
            L(
              `Команды «${command}» нет. Сначала создайте её: «запомни команду …».`,
              `There is no command «${command}». Create it first: «remember the command …».`,
            ),
            "error",
          );
          return true;
        }
        const routines = loadRoutines().filter((r) => r.command !== command);
        routines.push({ h, m, command, lastRun: 0 });
        saveRoutines(routines);
        ctx.reply(
          L(`Рутина: каждый день в ${hhmm(h, m)} — «${command}».`, `Routine: every day at ${hhmm(h, m)} — «${command}».`),
          "ok",
          L(`Рутину на ${hhmm(h, m)} поставил`, `Routine set for ${hhmm(h, m)}`),
        );
        return true;
      }
      case "myRoutines": {
        const list = loadRoutines();
        ctx.addMsg(
          "artus",
          list.length
            ? L(
                `Рутины:\n${list.map((r) => `• ${hhmm(r.h, r.m)} — «${r.command}»`).join("\n")}`,
                `Routines:\n${list.map((r) => `• ${hhmm(r.h, r.m)} — «${r.command}»`).join("\n")}`,
              )
            : L("Рутин нет. Скажите «каждый день в 9:00 — работа».", "No routines. Say «every day at 9:00 — work»."),
          "ok",
        );
        ctx.reply("", "ok", L(`Рутин: ${list.length}`, `Routines: ${list.length}`));
        return true;
      }
      case "delRoutine": {
        const command = String(intent.params.command ?? "");
        saveRoutines(loadRoutines().filter((r) => r.command !== command));
        ctx.reply(L(`Рутину «${command}» удалил.`, `Deleted the routine «${command}».`), "ok", L("Рутину удалил", "Routine deleted"));
        return true;
      }
      default:
        return false;
    }
  },

  init(ctx: SkillContext): void {
    ctxRef = ctx;
    // guard + хранение id: повторный init (HMR) плодил параллельные тики —
    // будильники звенели дважды (у notifs.ts такой guard уже был)
    if (tickTimer !== null) return;
    tickTimer = window.setInterval(tick, 20_000);
  },
};

registerSkill(skill);
