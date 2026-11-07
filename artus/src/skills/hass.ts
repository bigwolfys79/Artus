/**
 * Этап 20: умный дом через Home Assistant (REST API, локальная сеть).
 * «включи свет на кухне», «включи сцену вечер», «какая температура дома»,
 * «поставь 22 градуса», «список устройств». Нечёткий матч по friendly_name.
 * Токен хранится в настройках и НИКОГДА не попадает в журнал/чат.
 * Физические действия: выключить/включить ВСЕ светильники и сцены —
 * только с подтверждением; точечные — сразу (журналируются всегда).
 * Инструменты доступны рутинам: «каждый день в 9 — включи свет на кухне».
 * Максимальное логирование: hass:call / hass:states / hass:list / hass:match-fail.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { getSecret } from "../secrets";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface HassEntity { entity_id: string; name: string; domain: string; state: string; unit: string }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

function cfg(ctx: SkillContext): { url: string; token: string } | null {
  const url = (ctx.settings.haUrl ?? "").trim();
  const token = getSecret("haToken").trim(); // токен — из DPAPI-хранилища
  if (!url || !token) {
    ctx.logChat("artus", L("HA: не настроен (нет адреса или токена)", "HA: not configured (no address or token)"), false, "hass:cfg");
    ctx.reply(L("Умный дом не настроен. Укажите адрес сервера и токен Home Assistant в ⚙.", "Smart home is not configured. Set the server address and Home Assistant token in ⚙."), "");
    return null;
  }
  return { url, token };
}

/** Все световые/переключательные сущности. */
async function loadEntities(ctx: SkillContext, kind: string): Promise<HassEntity[] | null> {
  const c = cfg(ctx);
  if (!c) return null;
  try {
    const all = await invoke<HassEntity[]>("hass_states", { url: c.url, token: c.token });
    ctx.logChat("artus", L(`HA: получено ${all.length} сущностей`, `HA: got ${all.length} entities`), true, "hass:states");
    return all;
  } catch (e) {
    ctx.logChat("artus", L(`HA: список не получен (${e})`, `HA: could not get the list (${e})`), false, kind);
    ctx.reply(String(e), "error");
    return null;
  }
}

/** Нечёткий матч имени: все слова запроса в friendly_name (или entity_id). */
function matchEntities(all: HassEntity[], domain: string, name: string): HassEntity[] {
  const pool = all.filter((e) => e.domain === domain);
  const q = norm(name);
  if (!q) return pool;
  const words = q.split(/\s+/).filter(Boolean);
  return pool.filter((e) => {
    const hay = norm(`${e.name} ${e.entity_id}`);
    return words.every((w) => hay.includes(w));
  });
}

async function callService(
  ctx: SkillContext,
  domain: string,
  service: string,
  entity: string,
  dataJson?: string,
): Promise<boolean> {
  const c = cfg(ctx);
  if (!c) return false;
  try {
    await invoke("hass_call", { url: c.url, token: c.token, domain, service, entity, dataJson: dataJson ?? null });
    ctx.logChat("artus", `HA: ${domain}.${service} → ${entity}${dataJson ? ` (${dataJson})` : ""}`, true, "hass:call");
    return true;
  } catch (e) {
    ctx.logChat("artus", L(`HA: ${domain}.${service} → ${entity} не удалось (${e})`, `HA: ${domain}.${service} → ${entity} failed (${e})`), false, "hass:call");
    ctx.reply(String(e), "error");
    return false;
  }
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "hass",
  get name() { return L("Умный дом (Home Assistant)", "Smart home (Home Assistant)"); },
  get desc() {
    return L(
      "«включи свет на кухне», «включи сцену вечер», «какая температура дома», «список устройств»",
      "«turn on the kitchen light», «turn on the evening scene», «what's the temperature at home», «list devices»",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    let m = t.match(/^(включи|выключи)\s+(свет[а-яё]*|ламп[а-яё]*|люстру|торшер)(?:\s+(.+))?$/);
    if (m) {
      return { kind: "hassToggle", params: { name: m[3] ?? "", on: m[1] === "включи" }, reply: "" };
    }
    m = t.match(/^включи сцену\s+(.+)$/);
    if (m) return { kind: "hassScene", params: { name: m[1].trim() }, reply: "" };
    if (/^(какая температура|сколько градусов)(\s+(дома|в доме|в квартире))?$/.test(t)) {
      return { kind: "hassSensor", params: { name: "temperature" }, reply: "" };
    }
    m = t.match(/^(поставь|установи)\s+(?:температуру\s+)?(\d{1,2})(?:\s*градус[а-яё]*)?$/);
    if (m) return { kind: "hassClimate", params: { temp: parseInt(m[2], 10) }, reply: "" };
    if (/^(список устройств|что подключено)(\s+(умного дома|к умному дому))?$/.test(t)) {
      return { kind: "hassList", params: {}, reply: "" };
    }
    // английские команды (этап 33) — «turn on the scene …» ДО generic-света
    m = t.match(/^turn on (?:the )?scene (.+)$/);
    if (m) return { kind: "hassScene", params: { name: m[1].trim() }, reply: "" };
    // «turn on the light», «turn off the kitchen light» — световое слово обязательно,
    // иначе generic «turn on …» перехватил бы чужие фразы («turn on some music»)
    m = t.match(/^turn (on|off) (?:the )?(.+)$/);
    if (m && /\b(lights?|lamps?|chandelier)\b/.test(m[2])) {
      const name = m[2]
        .replace(/\b(?:lights?|lamps?|chandelier)\b/g, "")
        .replace(/^(?:in|on)\s+/, "")
        .replace(/\s+/g, " ")
        .trim();
      return { kind: "hassToggle", params: { name, on: m[1] === "on" }, reply: "" };
    }
    if (/^(what'?s the temperature( (at home|in the house))?|how (warm|cold|hot) is it (at home|inside))$/.test(t)) {
      return { kind: "hassSensor", params: { name: "temperature" }, reply: "" };
    }
    m = t.match(/^set (?:the )?temperature (?:to )?(\d{1,2})(?: degrees?)?$/);
    if (m) return { kind: "hassClimate", params: { temp: parseInt(m[1], 10) }, reply: "" };
    if (/^(list (the )?devices|what'?s connected)( (to|in) (the )?smart home)?$/.test(t)) {
      return { kind: "hassList", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "hassList {}",
      get desc() {
        return L(
          "список устройств Home Assistant по доменам",
          "list Home Assistant devices by domain",
        );
      },
    },
    {
      sig: "hassToggle {name, on}",
      get desc() {
        return L(
          'включить/выключить светильник: name — место или имя ("кухня"), пусто — все светильники (с подтверждением); on — true|false',
          'turn a light on/off: name — place or name ("kitchen"), empty — all lights (with confirmation); on — true|false',
        );
      },
    },
    {
      sig: "hassScene {name}",
      get desc() {
        return L(
          "включить сцену: name — имя сцены (с подтверждением)",
          "turn on a scene: name — scene name (with confirmation)",
        );
      },
    },
    {
      sig: "hassClimate {temp}",
      get desc() {
        return L(
          "задать температуру термостата: temp — градусы",
          "set the thermostat temperature: temp — degrees",
        );
      },
    },
    {
      sig: "hassSensor {name}",
      get desc() {
        return L(
          'показать показания сенсоров: name — "temperature"',
          'show sensor readings: name — "temperature"',
        );
      },
    },
  ],
  kinds: ["hassList", "hassToggle", "hassScene", "hassClimate", "hassSensor"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "hassToggle": {
        const name = String(intent.params.name ?? "").trim();
        const on = Boolean(intent.params.on);
        const all = await loadEntities(ctx, "hass:states");
        if (!all) return true;
        let lights = matchEntities(all, "light", name);
        if (name && !lights.length) {
          // «на кухне» может быть switch (розетка) — второй шанс
          lights = matchEntities(all, "switch", name);
        }
        if (!lights.length) {
          ctx.logChat("artus", L(`HA: светильники по запросу «${name}» не найдены (света всего ${all.filter((e) => e.domain === "light").length})`, `HA: no lights matching «${name}» (${all.filter((e) => e.domain === "light").length} lights total)`), true, "hass:match-fail");
          ctx.reply(name
            ? L(`Светильников «${name}» не нашла. Скажите «список устройств».`, `No lights matching «${name}». Say «list devices».`)
            : L("Светильников в HA нет.", "No lights in Home Assistant."), "");
          return true;
        }
        if (!name || lights.length > 5) {
          const label = name ? `«${name}»` : L("ВСЕ светильники", "ALL lights");
          if (!(await ctx.askConfirm(`${on ? L("Включить", "Turn on") : L("Выключить", "Turn off")} ${label} (${lights.length})?`))) {
            ctx.logChat("artus", L(`HA: пользователь отменил (${label}, ${lights.length} шт.)`, `HA: user cancelled (${label}, ${lights.length})`), true, "hass:call:declined");
            return true;
          }
        }
        const done: string[] = [];
        for (const l of lights) {
          if (await callService(ctx, "light", on ? "turn_on" : "turn_off", l.entity_id)) {
            done.push(l.name);
          }
        }
        if (done.length) {
          ctx.reply(`${on ? L("Включила", "Turned on") : L("Выключила", "Turned off")}: ${done.join(", ")}.`, "ok", on ? L("Включаю свет", "Turning on the lights") : L("Выключаю свет", "Turning off the lights"));
        }
        return true;
      }

      case "hassScene": {
        const name = String(intent.params.name ?? "").trim();
        const all = await loadEntities(ctx, "hass:states");
        if (!all) return true;
        const scenes = matchEntities(all, "scene", name);
        if (!scenes.length) {
          ctx.logChat("artus", L(`HA: сцена «${name}» не найдена`, `HA: scene «${name}» not found`), true, "hass:match-fail");
          ctx.reply(L(`Сцены «${name}» нет. Скажите «список устройств».`, `No scene «${name}». Say «list devices».`), "");
          return true;
        }
        const sc = scenes[0];
        if (await ctx.askConfirm(L(`Включить сцену «${sc.name}»? (изменит несколько устройств)`, `Turn on scene «${sc.name}»? (changes several devices)`))) {
          if (await callService(ctx, "scene", "turn_on", sc.entity_id)) {
            ctx.reply(L(`Сцена «${sc.name}» включена.`, `Scene «${sc.name}» is on.`), "ok", L("Сцену включила", "Scene is on"));
          }
        } else {
          ctx.logChat("artus", L("HA: пользователь отменил сцену", "HA: user cancelled the scene"), true, "hass:call:declined");
        }
        return true;
      }

      case "hassClimate": {
        // мусорная температура НЕ должна превращаться clamp'ом в +5°C:
        // сначала честная проверка числа, потом clamp
        const raw = Number(intent.params.temp);
        if (!Number.isFinite(raw) || raw <= 0) return false;
        const temp = Math.max(5, Math.min(35, raw));
        const all = await loadEntities(ctx, "hass:states");
        if (!all) return true;
        const climates = all.filter((e) => e.domain === "climate");
        if (!climates.length) {
          ctx.logChat("artus", L("HA: термостатов нет", "HA: no thermostats"), true, "hass:match-fail");
          ctx.reply(L("Термостатов в умном доме не нашла.", "No thermostats in the smart home."), "");
          return true;
        }
        for (const c of climates) {
          await callService(ctx, "climate", "set_temperature", c.entity_id, JSON.stringify({ temperature: temp }));
        }
        ctx.reply(L(`Температуру поставила на ${temp}° (${climates.map((c) => c.name).join(", ")}).`, `Temperature set to ${temp}° (${climates.map((c) => c.name).join(", ")}).`), "ok", L(`Ставлю ${temp} градусов`, `Setting ${temp} degrees`));
        return true;
      }

      case "hassSensor": {
        const name = String(intent.params.name ?? "temperature");
        const all = await loadEntities(ctx, "hass:states");
        if (!all) return true;
        const sensors = matchEntities(all, "sensor", name)
          .filter((s) => s.state && s.state !== "unavailable" && s.state !== "unknown");
        if (!sensors.length) {
          ctx.logChat("artus", L(`HA: сенсоры «${name}» не найдены или молчат`, `HA: sensors «${name}» not found or silent`), true, "hass:match-fail");
          ctx.reply(L("Температурных сенсоров с данными не нашла.", "No temperature sensors with data."), "");
          return true;
        }
        const lines = sensors.slice(0, 8).map((s) => `• ${s.name}: ${s.state}${s.unit}`);
        ctx.logChat("artus", L(`HA: сенсоры — ${sensors.map((s) => `${s.name}=${s.state}${s.unit}`).join("; ")}`, `HA: sensors — ${sensors.map((s) => `${s.name}=${s.state}${s.unit}`).join("; ")}`), true, "hass:states");
        ctx.reply(lines.join("\n"), "ok", `${sensors[0].name}: ${sensors[0].state}${sensors[0].unit}`);
        return true;
      }

      case "hassList": {
        const all = await loadEntities(ctx, "hass:states");
        if (!all) return true;
        const byDomain = new Map<string, string[]>();
        for (const e of all) {
          const arr = byDomain.get(e.domain) ?? [];
          arr.push(e.name);
          byDomain.set(e.domain, arr);
        }
        ctx.logChat(
          "artus",
          L(
            `HA: устройства — ${[...byDomain.entries()].map(([d, list]) => `${d}:${list.length}`).join(", ")}`,
            `HA: devices — ${[...byDomain.entries()].map(([d, list]) => `${d}:${list.length}`).join(", ")}`,
          ),
          true,
          "hass:list",
        );
        const lines = [...byDomain.entries()].map(([d, list]) => `${d} (${list.length}):\n${list.slice(0, 10).map((n) => `• ${n}`).join("\n")}${list.length > 10 ? "\n…" : ""}`);
        ctx.addMsg("artus", lines.join("\n\n"), "ok");
        ctx.reply("", "ok", L(`Устройств: ${all.length}`, `Devices: ${all.length}`));
        return true;
      }

      default:
        return false;
    }
  },
};

registerSkill(skill);
