/**
 * Этап 14: проактивная сводка — «что на сегодня», «сводка», «какие планы».
 * «Доброе утро» — обычное приветствие (brain.ts greet), сводку не вызываем.
 * Собирает в один ответ: погоду (Rust get_weather), расписание на сегодня
 * (будильники/рутины/повторы — этап 13), напоминания (reminders.ts)
 * и недавние факты (этап 5).
 * Каждый компонент изолирован: ошибка одного не роняет сводку и попадает
 * в журнал отдельной записью с тегом briefing:* (максимальное логирование).
 * Итоговую реплику в журнал пишет reply() (main.ts), здесь логируются компоненты.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { plural } from "../ru-speech";
import { L, getLang } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import { todaySchedule } from "./alarms";
import { pendingList } from "../reminders";

interface WeatherInfo {
  name: string; country: string; description: string; temp: number; feels: number;
  wind: number; hum: number; tomorrow: boolean; tmin: number; tmax: number;
}

interface Fact { text: string; tags?: string[]; ts?: number }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

function hhmm(h: number, m: number): string {
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const DAY_MS = 86_400_000;

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "briefing",
  get name() { return L("Проактивная сводка", "Daily briefing"); },
  get desc() {
    return L(
      "«доброе утро», «что на сегодня» — погода + будильники + рутины + напоминания + факты",
      "«what's on today» — weather + alarms + routines + reminders + facts",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    // английские команды (этап 33)
    if (
      /^(what'?s (on|for) today|what are (my|the) plans( for today)?|today'?s (plan|summary)|my day|brief(ing)?|daily summary)$/.test(t)
    ) {
      return { kind: "briefing", params: {}, reply: "" };
    }
    // «доброе утро» — обычное приветствие (brain.ts greet), сводку НЕ вызываем:
    // только явные просьбы о сводке (решение 01.11.2026).
    if (
      /^(сводка|дай сводку|сделай сводку|расскажи про сегодня|расскажи о сегодняшнем дне)$/.test(t) ||
      /^(что (на сегодня|у меня сегодня|меня ждёт( сегодня)?)|какие (планы|дела)( на сегодня)?|мой день)$/.test(t)
    ) {
      return { kind: "briefing", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "briefing {}",
      get desc() {
        return L(
          "сводка на сегодня: погода, будильники, рутины, напоминания, недавние факты",
          "today's briefing: weather, alarms, routines, reminders, recent facts",
        );
      },
    },
  ],
  kinds: ["briefing"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "briefing") return false;

    const now = new Date();
    const hh = now.getHours();
    const dayStart = new Date(now).setHours(0, 0, 0, 0);
    const nowMin = hh * 60 + now.getMinutes();

    const en = getLang() === "en";
    const greet = en
      ? hh < 6 ? "Good night" : hh < 12 ? "Good morning" : hh < 18 ? "Good afternoon" : "Good evening"
      : hh < 6 ? "Доброй ночи" : hh < 12 ? "Доброе утро" : hh < 18 ? "Добрый день" : "Добрый вечер";
    const dateLine = cap(now.toLocaleDateString(en ? "en-US" : "ru-RU", { weekday: "long", day: "numeric", month: "long" }));

    // ── 1. Погода ───────────────────────────────────────
    // Падение погоды не отменяет сводку — причина уходит в журнал.
    let weatherChat = "";
    let weatherSpoken = "";
    const city = (ctx.settings.city ?? "").trim();
    if (!city) {
      weatherChat = L("🌤 Погоду не покажу: город не указан — задайте его в ⚙.", "🌤 No weather: city is not set — configure it in ⚙.");
      ctx.logChat("artus", L("Сводка: погода пропущена — город не указан в настройках", "Summary: weather skipped — no city in settings"), false, "briefing:weather");
    } else {
      try {
        const w = await invoke<WeatherInfo>("get_weather", { city, tomorrow: false });
        const t = Math.round(w.temp);
        const wind = Math.round(w.wind);
        if (en) {
          weatherChat = `🌤 ${w.name}${w.country ? `, ${w.country}` : ""}: ${w.description}, ${t} degrees, wind up to ${wind} m/s`;
          weatherSpoken = `In ${w.name} it is ${t} degrees, wind up to ${wind} m/s`;
        } else {
          weatherChat = `🌤 ${w.name}${w.country ? `, ${w.country}` : ""}: ${w.description}, ${t} ${plural(t, ["градус", "градуса", "градусов"])}, ветер до ${wind} м/с`;
          weatherSpoken = `В ${w.name} ${t} ${plural(t, ["градус", "градуса", "градусов"])}, ветер до ${wind} м/с`;
        }
        ctx.logChat("artus", L(`Сводка: погода ${w.name} — ${w.description}, ${t}°`, `Summary: weather ${w.name} — ${w.description}, ${t}°`), true, "briefing:weather");
      } catch (e) {
        weatherChat = L("🌤 Погоду не узнал: нет связи с сервисом погоды.", "🌤 Could not fetch the weather: no connection to the weather service.");
        ctx.logChat("artus", L(`Сводка: погода не удалась (${e})`, `Summary: weather failed (${e})`), false, "briefing:weather");
      }
    }

    // ── 2. Расписание на сегодня (будильники/рутины/повторы, этап 13) ──
    let planLines: string[] = [];
    let planSpoken = "";
    try {
      const sched = todaySchedule();
      const alarms = sched.alarms.filter((a) => a.h * 60 + a.m >= nowMin);
      const routines = sched.routines;
      const repeats = sched.repeats.filter((r) => r.nextAt < dayStart + DAY_MS);
      for (const a of alarms) planLines.push(L(`⏰ будильник ${hhmm(a.h, a.m)}${a.text ? ` — ${a.text}` : ""}`, `⏰ alarm ${hhmm(a.h, a.m)}${a.text ? ` — ${a.text}` : ""}`));
      for (const r of routines) planLines.push(L(`🔁 рутина ${hhmm(r.h, r.m)} — «${r.command}»`, `🔁 routine ${hhmm(r.h, r.m)} — «${r.command}»`));
      for (const r of repeats) {
        const every = Math.round(r.everyMs / 60_000);
        const at = hhmm(new Date(r.nextAt).getHours(), new Date(r.nextAt).getMinutes());
        planLines.push(L(`⏲ «${r.text}» каждые ${every} ${plural(every, ["минуту", "минуты", "минут"])} (ближайшее в ${at})`, `⏲ «${r.text}» every ${every} min (next at ${at})`));
      }
      const planCount = alarms.length + routines.length + repeats.length;
      ctx.logChat(
        "artus",
        L(
          `Сводка: расписание — будильников ${alarms.length}, рутин ${routines.length}, повторов сегодня ${repeats.length}`,
          `Summary: schedule — ${alarms.length} alarms, ${routines.length} routines, ${repeats.length} repeats today`,
        ),
        true,
        "briefing:schedule",
      );
      planSpoken = planCount
        ? L(
            `Запланировано: ${plural(alarms.length, ["будильник", "будильника", "будильников"])}, ${plural(routines.length, ["рутина", "рутины", "рутин"])}, ${plural(repeats.length, ["повтор напоминания", "повтора напоминания", "повторов напоминания"])}.`,
            `Scheduled: ${alarms.length} alarms, ${routines.length} routines, ${repeats.length} repeating reminders.`,
          )
        : "";
    } catch (e) {
      ctx.logChat("artus", L(`Сводка: расписание не прочитал (${e})`, `Summary: could not read the schedule (${e})`), false, "briefing:schedule");
    }

    // ── 3. Напоминания (reminders.ts) ───────────────────
    let remindLines: string[] = [];
    let remindSpoken = "";
    try {
      const pending = pendingList();
      const today = pending.filter((r) => r.at < dayStart + DAY_MS);
      const later = pending.length - today.length;
      for (const r of today.slice(0, 5)) {
        const d = new Date(r.at);
        remindLines.push(`🔔 ${hhmm(d.getHours(), d.getMinutes())} — ${r.text}`);
      }
      if (later > 0) remindLines.push(L(`🔔 ещё ${later} ${plural(later, ["напоминание", "напоминания", "напоминаний"])} на следующие дни`, `🔔 ${later} more reminders on the following days`));
      remindSpoken = pending.length
        ? L(
            `${plural(pending.length, ["Активное напоминание", "Активных напоминания", "Активных напоминаний"])}: ${pending.length}.`,
            `${pending.length} active reminders.`,
          )
        : L("Напоминаний нет.", "No reminders.");
      ctx.logChat("artus", L(`Сводка: напоминаний активных ${pending.length}, из них сегодня ${today.length}`, `Summary: ${pending.length} active reminders, ${today.length} today`), true, "briefing:reminders");
    } catch (e) {
      ctx.logChat("artus", L(`Сводка: напоминания не прочитал (${e})`, `Summary: could not read reminders (${e})`), false, "briefing:reminders");
    }

    // ── 4. Факты (этап 5) ───────────────────────────────
    let factsLine = "";
    try {
      const count = await invoke<number>("facts_count").catch(() => 0);
      if (count) {
        const facts = await invoke<Fact[]>("facts_list");
        const recent = [...facts].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).slice(0, 3);
        factsLine = L(
          `🧠 В памяти ${count} ${plural(count, ["факт", "факта", "фактов"])}${recent.length ? `. Недавние: ${recent.map((f) => `«${f.text}»`).join(", ")}` : ""}`,
          `🧠 ${count} facts in memory${recent.length ? `. Recent: ${recent.map((f) => `«${f.text}»`).join(", ")}` : ""}`,
        );
        ctx.logChat("artus", L(`Сводка: фактов в памяти ${count}, показал ${recent.length}`, `Summary: ${count} facts in memory, showing ${recent.length}`), true, "briefing:facts");
      } else {
        ctx.logChat("artus", L("Сводка: память фактов пуста", "Summary: fact memory is empty"), true, "briefing:facts");
      }
    } catch (e) {
      ctx.logChat("artus", L(`Сводка: факты не прочитал (${e})`, `Summary: could not read facts (${e})`), false, "briefing:facts");
    }

    // ── Сборка ответа ───────────────────────────────────
    const planBlock = planLines.length || remindLines.length
      ? L("📋 На сегодня:\n", "📋 Today:\n") + [...planLines, ...remindLines].map((l) => `• ${l}`).join("\n")
      : L("📋 На сегодня ничего не запланировано.", "📋 Nothing scheduled for today.");

    const chat = en
      ? `${greet}! Today is ${dateLine}.\n\n${weatherChat}\n\n${planBlock}${factsLine ? `\n\n${factsLine}` : ""}`
      : `${greet}! Сегодня ${dateLine}.\n\n${weatherChat}\n\n${planBlock}${factsLine ? `\n\n${factsLine}` : ""}`;

    // Голосом — короткая версия: приветствие, погода, счётчики планов.
    const spokenParts = [`${greet}.`];
    if (weatherSpoken) spokenParts.push(weatherSpoken);
    spokenParts.push(planSpoken || L("На сегодня ничего не запланировано.", "Nothing scheduled for today."));
    spokenParts.push(remindSpoken);

    ctx.reply(chat, "ok", spokenParts.join(" "));
    return true;
  },
};

registerSkill(skill);
