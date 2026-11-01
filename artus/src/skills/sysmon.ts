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

/** Минуты → «1 час», «30 минут», «2 часа 30 минут» — для подтверждения и ответа. */
function humanDelay(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} ${plural(h, ["час", "часа", "часов"])}`);
  if (m) parts.push(`${m} ${plural(m, ["минуту", "минуты", "минут"])}`);
  return parts.join(" ") || "1 минуту";
}

const skill: Skill = {
  id: "sysmon",
  name: "Контроль системы",
  desc: "«место на диске», «температура», «выключи через час», «как компьютер»",

  match(text: string): Intent | null {
    const t = norm(text);

    // отложенное выключение/перезагрузка — ПЕРВЫМ: забирает у brain.ts
    // только фразы с «через N»; обычное «выключи компьютер» остаётся ядру
    if (/выключи|перезагруз|выруб|shutdown/i.test(t)) {
      const delay = parseDelay(t);
      if (delay) {
        const action = /перезагруз/.test(t) ? "restart" : "shutdown";
        return { kind: "delayedPower", params: { action, minutes: delay }, reply: "" };
      }
    }

    if (/(сколько|есть ли|хватит ли)\s+(свободного\s+)?места|место на диск|статус диск|проверь диск|емкость диск/.test(t)) {
      return { kind: "sysDisk", params: {}, reply: "" };
    }
    if (/температур/.test(t)) {
      return { kind: "sysTemp", params: {}, reply: "" };
    }
    if (/^(как (там )?(компьютер|комп|пк)|полный статус( системы)?|вс[её] ли в порядке|как ты себя чувств)/.test(t)) {
      return { kind: "sysStatus", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "sysDisk {}", desc: "свободное место на дисках" },
    { sig: "sysTemp {}", desc: "температура процессора/системы (если датчик доступен)" },
    { sig: "sysStatus {}", desc: "полный статус компьютера: CPU, память, диск, температура, батарея" },
    { sig: "delayedPower {action, minutes}", desc: 'отложенное выключение/перезагрузка: action — "shutdown"|"restart", minutes — через сколько минут', dangerous: true },
  ],
  kinds: ["sysDisk", "sysTemp", "sysStatus", "delayedPower"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "sysDisk": {
        try {
          const disks = await invoke<DiskInfo[]>("sys_disk");
          const lines = disks.map((d) => {
            const usedPct = Math.round((1 - d.free_gb / d.total_gb) * 100);
            return `• ${d.drive}: свободно ${d.free_gb.toFixed(1)} из ${d.total_gb.toFixed(1)} ГБ (${usedPct}% занято)`;
          });
          ctx.logChat("artus", `Диски: ${disks.map((d) => `${d.drive} ${d.free_gb}/${d.total_gb} ГБ`).join(", ")}`, true, "sysmon:disk");
          ctx.reply(lines.join("\n"), "ok", `Свободно ${disks[0].free_gb.toFixed(0)} из ${disks[0].total_gb.toFixed(0)} гигабайт на диске Ц`);
          return true;
        } catch (e) {
          ctx.logChat("artus", `Диски: не удалось (${e})`, false, "sysmon:disk");
          ctx.reply("Не смог узнать состояние дисков.", "error");
          return true;
        }
      }

      case "sysTemp": {
        const temp = await invoke<number | null>("sys_temp").catch(() => "err" as const);
        if (typeof temp === "number") {
          ctx.logChat("artus", `Температура: ${temp}°C`, true, "sysmon:temp");
          ctx.reply(`Температура системы: ${temp}°C`, "ok", `Температура ${temp} градусов`);
        } else {
          ctx.logChat(
            "artus",
            `Температура: датчик недоступен${temp === "err" ? " (ошибка запроса)" : " (платформа не отдаёт)"}`,
            false,
            "sysmon:temp",
          );
          ctx.reply("Датчик температуры недоступен — платформа его не отдаёт. Это норма для многих десктопов.", "");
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
          ctx.logChat("artus", `Статус: CPU ${sys.cpu_load ?? "?"}%, память ${sys.mem_free_gb ?? "?"}/${sys.mem_total_gb ?? "?"} ГБ, батарея ${sys.battery_percent ?? "—"}`, true, "sysmon:status:sysinfo");
        } catch (e) {
          ctx.logChat("artus", `Статус: system_info не удался (${e})`, false, "sysmon:status:sysinfo");
        }
        try {
          disks = await invoke<DiskInfo[]>("sys_disk");
          ctx.logChat("artus", `Статус: диски ${disks.map((d) => `${d.drive} ${d.free_gb}/${d.total_gb}`).join(", ")}`, true, "sysmon:status:disk");
        } catch (e) {
          ctx.logChat("artus", `Статус: диски не удались (${e})`, false, "sysmon:status:disk");
        }
        try {
          temp = await invoke<number | null>("sys_temp");
          ctx.logChat("artus", `Статус: температура ${temp ?? "нет датчика"}`, true, "sysmon:status:temp");
        } catch (e) {
          ctx.logChat("artus", `Статус: температура не удалась (${e})`, false, "sysmon:status:temp");
        }
        ctx.typing(false);
        if (!sys && !disks && temp === null) {
          ctx.reply("Систему проверить не удалось — ни один компонент не ответил.", "error");
          return true;
        }
        const lines: string[] = [];
        if (sys) {
          const memUsed = sys.mem_total_gb !== null && sys.mem_free_gb !== null
            ? (sys.mem_total_gb - sys.mem_free_gb).toFixed(1) : "?";
          lines.push(
            `Компьютер: ${sys.computer} (пользователь ${sys.user})`,
            `CPU: ${sys.cpu_load ?? "?"}% загрузка`,
            `Память: ${memUsed} / ${sys.mem_total_gb ?? "?"} ГБ занято`,
          );
          if (sys.battery_percent !== null) {
            lines.push(`Батарея: ${sys.battery_percent}%${sys.battery_charging ? " (заряжается)" : ""}`);
          }
        }
        if (disks) {
          for (const d of disks) {
            const usedPct = Math.round((1 - d.free_gb / d.total_gb) * 100);
            lines.push(`Диск ${d.drive}: свободно ${d.free_gb.toFixed(1)} из ${d.total_gb.toFixed(1)} ГБ (${usedPct}% занято)`);
          }
        }
        lines.push(`Температура: ${temp !== null ? `${temp}°C` : "датчик недоступен"}`);
        const spoken = sys
          ? `Процессор загружен на ${sys.cpu_load ?? 0} процентов, температура ${temp !== null ? `${temp} градусов` : "неизвестна"}`
          : lines[0];
        ctx.reply(lines.join("\n"), "ok", spoken);
        return true;
      }

      case "delayedPower": {
        const action = String(intent.params.action ?? "shutdown") === "restart" ? "restart" : "shutdown";
        const minutes = Math.max(1, Math.round(Number(intent.params.minutes) || 0));
        const label = action === "restart" ? "Перезагрузить" : "Выключить";
        if (await ctx.askConfirm(`${label} компьютер через ${humanDelay(minutes)}?`)) {
          try {
            await invoke("power_action", { action, confirmed: true, delaySecs: minutes * 60 });
            ctx.logChat("artus", `${label} запланировано через ${humanDelay(minutes)} (shutdown /t ${minutes * 60})`, true, "sysmon:delayed");
            ctx.reply(
              `${label === "Перезагрузить" ? "Перезагрузка" : "Выключение"} запланировано через ${humanDelay(minutes)}. Отменить — скажите «отмени выключение».`,
              "ok",
              `Запланировала через ${humanDelay(minutes)}`,
            );
          } catch (e) {
            ctx.logChat("artus", `Отложенное ${action}: не удалось (${e})`, false, "sysmon:delayed");
            ctx.reply(`Не смог запланировать: ${e}`, "error");
          }
        } else {
          ctx.logChat("artus", `Отложенное ${action} через ${humanDelay(minutes)}: пользователь отменил`, true, "sysmon:delayed:declined");
        }
        return true;
      }

      default:
        return false;
    }
  },
};

registerSkill(skill);
