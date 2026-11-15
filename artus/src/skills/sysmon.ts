/**
 * Этап 22: контроль системы — диск, температура, отложенное выключение,
 * полный статус. Ядро уже умеет немедленные выключение/сон/блокировку
 * (brain.ts) и базовый system_info (CPU/память/батарея); скилл добавляет
 * диск/температуру/задержку и собирает сводку «как компьютер».
 * Матчеры «выключи через час» забирают фразы у brain.ts ДО него — у ядра
 * только немедленное выключение (10 с), конфликтов нет.
 * Максимальное логирование: каждая команда и каждая компонента сводки —
 * отдельная запись (sysmon:*).
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { plural } from "../ru-speech";
import { L } from "../i18n";
import { driveSpoken, parseDrive } from "./maint"; // общий парсер буквы диска (этап 39) + имена букв для озвучки
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface DiskInfo { drive: string; total_gb: number; free_gb: number }

interface SysInfo {
  cpu_load: number | null;
  mem_total_gb: number | null;
  mem_free_gb: number | null;
  battery_percent: number | null;
  battery_charging: boolean | null;
  user: string;
  computer: string;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

/** «через 30 минут» / «через 2 часа» / «через полчаса» → минуты.
 *  ВАЖНО: [а-яё], не \w — в JS \w не берёт кириллицу. */
function parseDelay(t: string): number | null {
  const m = t.match(/через\s+(\d+)\s*(минут[а-яё]*|час[а-яё]*|секунд[а-яё]*)/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (m[2].startsWith("час")) return n * 60;
    if (m[2].startsWith("секунд")) return Math.max(1, Math.round(n / 60)); // секунды → целые минуты
    return n;
  }
  if (/через\s+полчаса/.test(t)) return 30;
  if (/через\s+час(?![а-яё])/.test(t)) return 60;
  return null;
}

/** «in an hour» / «in 30 minutes» / «in half an hour» → минуты (этап 33). */
function parseDelayEn(t: string): number | null {
  const m = t.match(/in\s+(a|an)?\s*(\d+|half an hour)\s*(seconds?|minutes?|hours?)?/);
  if (!m) return null;
  if (m[2] === "half an hour") return 30;
  const n = parseInt(m[2], 10);
  if (!n) return null;
  const unit = m[3] ?? "minutes";
  if (unit.startsWith("hour")) return n * 60;
  if (unit.startsWith("second")) return Math.max(1, Math.round(n / 60));
  return n;
}

/** Минуты → «1 час», «30 минут», «2 часа 30 минут» — для подтверждения и ответа. */
function humanDelay(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} ${plural(h, ["час", "часа", "часов"])}`);
  if (m) parts.push(`${m} ${plural(m, ["минуту", "минуты", "минут"])}`);
  return parts.join(" ") || "1 минуту";
}

/** Минуты → «1 hour», «30 minutes» (этап 33). */
function humanDelayEnMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} hour${h > 1 ? "s" : ""}`);
  if (m) parts.push(`${m} minute${m > 1 ? "s" : ""}`);
  return parts.join(" ") || "1 minute";
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "sysmon",
  get name() { return L("Контроль системы", "System monitor"); },
  get desc() {
    return L(
      "«место на диске», «температура», «выключи через час», «как компьютер»",
      "«disk space», «temperature», «shut down in an hour», «how's the computer»",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);

    // отложенное выключение/перезагрузка — ПЕРВЫМ: забирает у brain.ts
    // только фразы с «через»; обычное «выключи компьютер» остаётся ядру.
    // Явный посторонний объект («выключи свет/колонку через 10 минут») —
    // НЕ выключение ПК: не перехватываем (en-матчер ниже уже требует
    // computer/pc/machine, здесь хотя бы чёрный список бытового)
    if (/выключи|перезагруз|выруб|shutdown/i.test(t)) {
      const delay = parseDelay(t);
      if (delay) {
        // «сделай напоминание выключить курицу через 10 минут» — напоминание,
        // а не выключение ПК: «выключи» входит в «выключить» (кейс 2026-11-10)
        if (/напомин|напомни|remind/i.test(t)) {
          return null;
        }
        if (/свет|ламп|торшер|колонк|наушник|утюг|телевизор|(?<!\S)тв(?!\S)|приставк|музык|радио|чайник|кофеварк|кондицион|обогревател|увлажнител|вентилятор|пылесос/.test(t)) {
          return null;
        }
        // явный объект после «выключи/выключить», который не компьютер
        // («выключить курицу через 10 минут»), — тоже не выключение ПК;
        // «выключи через полчаса» без объекта остаётся нашим (эллипсис из справки)
        const om = t.match(/выключ(?:и|ить)\s+([а-яё]+(?:\s+[а-яё]+)?)/);
        if (om && !/^(через|после)/.test(om[1]) && !/комп(ьютер)?|пк|виндовс|системник|ноутбук/.test(om[1])) {
          return null;
        }
        const action = /перезагруз/.test(t) ? "restart" : "shutdown";
        return { kind: "delayedPower", params: { action, minutes: delay }, reply: "" };
      }
    }

    if (/(сколько|есть ли|хватит ли)\s+(свободного\s+)?места|место на диск|статус диск|проверь диск|емкость диск/.test(t)) {
      // «сколько места на диске d» — с буквой (этап 39-доп); без буквы — все диски
      return { kind: "sysDisk", params: { drive: parseDrive(t) ?? "" }, reply: "" };
    }
    if (/температур|temperature/.test(t)) {
      return { kind: "sysTemp", params: {}, reply: "" };
    }
    if (/^(как (там )?(компьютер|комп|пк)|полный статус( системы)?|вс[её] ли в порядке|как ты себя чувств)/.test(t)) {
      return { kind: "sysStatus", params: {}, reply: "" };
    }
    // английские команды (этап 33)
    let m = t.match(/(?:shut ?down|turn off|restart|reboot)(?: the)? (?:computer|pc|machine) in\s+(.+)$/);
    if (m) {
      const delay = parseDelayEn(m[1]);
      if (delay) {
        const action = /restart|reboot/.test(t) ? "restart" : "shutdown";
        return { kind: "delayedPower", params: { action, minutes: delay }, reply: "" };
      }
    }
    if (/space (on|left on) (the )?disks?|disk (space|usage)|how much (free )?space/.test(t)) {
      return { kind: "sysDisk", params: { drive: parseDrive(t) ?? "" }, reply: "" };
    }
    if (/^(how('s| is) (the |my )?(computer|pc|machine)|full (system )?status|system status|how are you doing(,? (computer|artus))?)$/.test(t)) {
      return { kind: "sysStatus", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "sysDisk {drive?}",
      get desc() {
        return L(
          "свободное место на дисках; drive — буква конкретного диска (C, D…), если не указана — все диски",
          "free disk space; drive — the letter of a specific drive (C, D…), if omitted — all drives",
        );
      },
    },
    {
      sig: "sysTemp {}",
      get desc() { return L("температура процессора/системы (если датчик доступен)", "CPU/system temperature (if the sensor is available)"); },
    },
    {
      sig: "sysStatus {}",
      get desc() { return L("полный статус компьютера: CPU, память, диск, температура, батарея", "full computer status: CPU, memory, disks, temperature, battery"); },
    },
    {
      sig: "delayedPower {action, minutes}",
      get desc() {
        return L(
          'отложенное выключение/перезагрузка: action — "shutdown"|"restart", minutes — через сколько минут',
          'delayed shutdown/restart: action — "shutdown"|"restart", minutes — after how many minutes',
        );
      },
      dangerous: true,
    },
  ],
  kinds: ["sysDisk", "sysTemp", "sysStatus", "delayedPower"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "sysDisk": {
        // бэкенд отдаёт буквы с двоеточием («D:») — нормализуем (кейс 15.11.2026:
        // «сколько места на диске d» не совпадало с «D:» и падало в «не нашёл»)
        const normDrive = (s: string) => s.replace(/[^a-z]/gi, "").toUpperCase();
        try {
          const all = await invoke<DiskInfo[]>("sys_disk");
          const want = normDrive(String(intent.params.drive ?? "")).slice(0, 1);
          const disks = want ? all.filter((d) => normDrive(d.drive) === want) : all;
          if (want && !disks.length) {
            // назвали несуществующий диск — не молчим, показываем, что есть
            ctx.logChat("artus", L(`Диски: ${want} в системе нет`, `Disks: ${want} not found`), false, "sysmon:disk");
            ctx.reply(
              L(`Диска ${want} в системе не нашёл. Есть: ${all.map((d) => normDrive(d.drive)).join(", ")}.`, `Drive ${want} not found. Available: ${all.map((d) => normDrive(d.drive)).join(", ")}.`),
              "error",
            );
            return true;
          }
          ctx.logChat("artus", L(`Диски: ${disks.map((d) => `${normDrive(d.drive)} ${d.free_gb}/${d.total_gb} ГБ`).join(", ")}`, `Disks: ${disks.map((d) => `${normDrive(d.drive)} ${d.free_gb}/${d.total_gb} GB`).join(", ")}`), true, "sysmon:disk");
          const lines = disks.map((d) => {
            const usedPct = Math.round((1 - d.free_gb / d.total_gb) * 100);
            return `• ${normDrive(d.drive)}: ${L("свободно", "free")} ${d.free_gb.toFixed(1)} ${L("из", "of")} ${d.total_gb.toFixed(1)} GB (${usedPct}% ${L("занято", "used")})`;
          });
          const spokenDrive = normDrive(disks[0].drive);
          // ru-озвучка: «дэ»/«цэ» вместо латинской буквы (Piper её глотает)
          ctx.reply(lines.join("\n"), "ok", L(`${disks[0].free_gb.toFixed(0)} из ${disks[0].total_gb.toFixed(0)} гигабайт свободно на диске ${driveSpoken(spokenDrive)}`, `${disks[0].free_gb.toFixed(0)} of ${disks[0].total_gb.toFixed(0)} gigabytes free on drive ${spokenDrive}`));
          return true;
        } catch (e) {
          ctx.logChat("artus", L(`Диски: не удалось (${e})`, `Disks: failed (${e})`), false, "sysmon:disk");
          ctx.reply(L("Не смог узнать состояние дисков.", "Could not check the disks."), "error");
          return true;
        }
      }

      case "sysTemp": {
        const temp = await invoke<number | null>("sys_temp").catch(() => "err" as const);
        if (typeof temp === "number") {
          ctx.logChat("artus", L(`Температура: ${temp}°C`, `Temperature: ${temp}°C`), true, "sysmon:temp");
          ctx.reply(`${L("Температура системы", "System temperature")}: ${temp}°C`, "ok", `${L("Температура", "Temperature")} ${temp} ${L("градусов", "degrees")}`);
        } else {
          ctx.logChat(
            "artus",
            L(
              `Температура: датчик недоступен${temp === "err" ? " (ошибка запроса)" : " (платформа не отдаёт)"}`,
              `Temperature: sensor unavailable${temp === "err" ? " (request error)" : " (not exposed by the platform)"}`,
            ),
            false,
            "sysmon:temp",
          );
          ctx.reply(L("Датчик температуры недоступен — платформа его не отдаёт. Это норма для многих десктопов.", "The temperature sensor is unavailable — the platform does not expose it. This is normal for many desktops."), "");
        }
        return true;
      }

      case "sysStatus": {
        ctx.typing(true);
        // каждая компонента изолирована: сбой одной не роняет сводку
        let sys: SysInfo | null = null;
        let disks: DiskInfo[] | null = null;
        let temp: number | null = null;
        try {
          sys = await invoke<SysInfo>("system_info");
          ctx.logChat("artus", L(`Статус: CPU ${sys.cpu_load ?? "?"}%, память ${sys.mem_free_gb ?? "?"}/${sys.mem_total_gb ?? "?"} ГБ, батарея ${sys.battery_percent ?? "—"}`, `Status: CPU ${sys.cpu_load ?? "?"}%, memory ${sys.mem_free_gb ?? "?"}/${sys.mem_total_gb ?? "?"} GB, battery ${sys.battery_percent ?? "—"}`), true, "sysmon:status:sysinfo");
        } catch (e) {
          ctx.logChat("artus", L(`Статус: system_info не удался (${e})`, `Status: system_info failed (${e})`), false, "sysmon:status:sysinfo");
        }
        try {
          disks = await invoke<DiskInfo[]>("sys_disk");
          ctx.logChat("artus", L(`Статус: диски ${disks.map((d) => `${d.drive} ${d.free_gb}/${d.total_gb}`).join(", ")}`, `Status: disks ${disks.map((d) => `${d.drive} ${d.free_gb}/${d.total_gb}`).join(", ")}`), true, "sysmon:status:disk");
        } catch (e) {
          ctx.logChat("artus", L(`Статус: диски не удались (${e})`, `Status: disks failed (${e})`), false, "sysmon:status:disk");
        }
        try {
          temp = await invoke<number | null>("sys_temp");
          ctx.logChat("artus", L(`Статус: температура ${temp ?? "нет датчика"}`, `Status: temperature ${temp ?? "no sensor"}`), true, "sysmon:status:temp");
        } catch (e) {
          ctx.logChat("artus", L(`Статус: температура не удалась (${e})`, `Status: temperature failed (${e})`), false, "sysmon:status:temp");
        }
        ctx.typing(false);
        if (!sys && !disks && temp === null) {
          ctx.reply(L("Систему проверить не удалось — ни один компонент не ответил.", "Could not check the system — no component responded."), "error");
          return true;
        }
        const lines: string[] = [];
        if (sys) {
          const memUsed = sys.mem_total_gb !== null && sys.mem_free_gb !== null
            ? (sys.mem_total_gb - sys.mem_free_gb).toFixed(1) : "?";
          lines.push(
            L("Компьютер", "Computer") + `: ${sys.computer} (${L("пользователь", "user")} ${sys.user})`,
            `CPU: ${sys.cpu_load ?? "?"}% ${L("загрузка", "load")}`,
            L("Память", "Memory") + `: ${memUsed} / ${sys.mem_total_gb ?? "?"} GB`,
          );
          if (sys.battery_percent !== null) {
            lines.push(L("Батарея", "Battery") + `: ${sys.battery_percent}%${sys.battery_charging ? L(" (заряжается)", " (charging)") : ""}`);
          }
        }
        if (disks) {
          for (const d of disks) {
            const usedPct = Math.round((1 - d.free_gb / d.total_gb) * 100);
            lines.push(`${L("Диск", "Disk")} ${d.drive}: ${L("свободно", "free")} ${d.free_gb.toFixed(1)} / ${d.total_gb.toFixed(1)} GB (${usedPct}% ${L("занято", "used")})`);
          }
        }
        lines.push(`${L("Температура", "Temperature")}: ${temp !== null ? `${temp}°C` : L("датчик недоступен", "sensor unavailable")}`);
        const spoken = sys
          ? L(
              `Процессор загружен на ${sys.cpu_load ?? 0} процентов, температура ${temp !== null ? `${temp} градусов` : "неизвестна"}`,
              `CPU at ${sys.cpu_load ?? 0} percent, temperature ${temp !== null ? `${temp} degrees` : "unknown"}`,
            )
          : lines[0];
        ctx.reply(lines.join("\n"), "ok", spoken);
        return true;
      }

      case "delayedPower": {
        const action = String(intent.params.action ?? "shutdown") === "restart" ? "restart" : "shutdown";
        const minutes = Math.max(1, Math.round(Number(intent.params.minutes) || 0));
        const label = L(action === "restart" ? "Перезагрузить" : "Выключить", action === "restart" ? "Restart" : "Shut down");
        const inMin = L(`через ${humanDelay(minutes)}`, `in ${humanDelayEnMinutes(minutes)}`);
        if (await ctx.askConfirm(`${label} ${L("компьютер", "the computer")} ${inMin}?`)) {
          try {
            await invoke("power_action", { action, confirmed: true, delaySecs: minutes * 60 });
            ctx.logChat("artus", L(`${label} запланировано через ${humanDelay(minutes)} (shutdown /t ${minutes * 60})`, `${label} scheduled ${inMin} (shutdown /t ${minutes * 60})`), true, "sysmon:delayed");
            ctx.reply(
              action === "restart"
                ? L(`Перезагрузка запланирована через ${humanDelay(minutes)}. Отменить — скажите «отмени выключение».`, `Restart scheduled ${inMin}. To cancel, say «cancel the shutdown».`)
                : L(`Выключение запланировано через ${humanDelay(minutes)}. Отменить — скажите «отмени выключение».`, `Shutdown scheduled ${inMin}. To cancel, say «cancel the shutdown».`),
              "ok",
              L(`Запланировала через ${humanDelay(minutes)}`, `Scheduled ${inMin}`),
            );
          } catch (e) {
            ctx.logChat("artus", L(`Отложенное ${action}: не удалось (${e})`, `Delayed ${action}: failed (${e})`), false, "sysmon:delayed");
            ctx.reply(`${L("Не смог запланировать", "Could not schedule")}: ${e}`, "error");
          }
        } else {
          ctx.logChat("artus", L(`Отложенное ${action} через ${humanDelay(minutes)}: пользователь отменил`, `Delayed ${action} ${inMin}: cancelled by the user`), true, "sysmon:delayed:declined");
        }
        return true;
      }

      default:
        return false;
    }
  },
};

registerSkill(skill);
