/**
 * Регрессионные тесты на находки аудита (волны 1–4):
 *   1. streams — частичный (twitch-only) опрос не портит общий кэш 90 с;
 *   2. hass — мусорная температура не превращается clamp'ом в +5°C;
 *   3. sysmon — «выключи свет/колонку через N минут» не выключает ПК;
 *   4. registry — дубликат id не проходит молча (console.warn);
 *   5. word/excel — findFile находит имя файла в конце фразы (lookahead fix);
 *   6. util — withTimeout отклоняется по таймауту, levenshtein — база.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tts.ts при загрузке модуля спрашивает метку окна у Tauri — в тестах главное окно
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invokeMock(...a),
}));

import type { SkillContext } from "./types";
import type { Settings } from "../settings";
import type { Intent } from "../brain";
import { skill as streams, resetStreamsCacheForTest } from "./streams";
import { skill as hass } from "./hass";
import { skill as sysmon } from "./sysmon";
import { skill as word } from "./word";
import { skill as excel } from "./excel";
import { registerSkill } from "./registry";
import { withTimeout, levenshtein } from "../util";
import { setSecret } from "../secrets";

/** Тестовый двойник SkillContext (как в state.test.ts). */
function makeCtx(): SkillContext & { replies: string[]; spoken: string[]; msgs: string[]; logs: string[] } {
  const s = { replies: [] as string[], spoken: [] as string[], msgs: [] as string[], logs: [] as string[] };
  return {
    replies: s.replies,
    spoken: s.spoken,
    msgs: s.msgs,
    logs: s.logs,
    reply(text: string, _cls?: string, spoken?: string) {
      s.replies.push(text);
      if (spoken) s.spoken.push(spoken);
    },
    addMsg(_role: "user" | "artus", text: string) {
      s.msgs.push(text);
      return document.createElement("div");
    },
    typing() {},
    async askConfirm() {
      return true;
    },
    async runIntent(_intent: Intent) {},
    logChat(_kind: "user" | "artus", text: string) {
      s.logs.push(text);
    },
    settings: {} as Settings,
  };
}

beforeEach(() => {
  invokeMock.mockReset();
  resetStreamsCacheForTest();
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── 1. streams: частичный опрос не портит кэш ───────────────────────────────

describe("аудит: streams — кэш только для полного опроса", () => {
  const both = { streamsTwitch: "papich", streamsYoutube: "@moya" } as Settings;

  async function setupSecrets() {
    await setSecret("twitchClientId", "cid");
    await setSecret("twitchSecret", "sec");
  }

  it("после twitch-only запроса полный запрос НЕ отдаёт урезанный кэш", async () => {
    await setupSecrets();
    let twitchCalls = 0;
    let youtubeCalls = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_streams") {
        twitchCalls++;
        return [{ platform: "twitch", channel: "Papich", title: "Ранкед", game: "Dota 2", viewers: 1, url: "" }];
      }
      if (cmd === "youtube_live") {
        youtubeCalls++;
        return [{ platform: "youtube", channel: "Мой канал", title: "Стрим!", game: "", viewers: 0, url: "" }];
      }
      return null;
    });

    // частичный запрос: «кто стримит на твиче» (site=twitch)
    const ctx1 = makeCtx();
    ctx1.settings = both;
    await streams.exec?.({ kind: "streamsWho", params: { site: "twitch" }, reply: "" }, ctx1);
    expect(twitchCalls).toBe(1);
    expect(youtubeCalls).toBe(0); // youtube даже не спрашивали

    // полный запрос: должен пойти в сеть заново, а не отдать twitch-only кэш
    const ctx2 = makeCtx();
    ctx2.settings = both;
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, ctx2);
    expect(twitchCalls).toBe(2);
    expect(youtubeCalls).toBe(1); // раньше: 0 — youtube съел частичный кэш
    expect(ctx2.msgs.join(" ")).toContain("Стрим!");
  });

  it("полный запрос кэшируется: повтор в пределах 90 с не бьёт по API", async () => {
    await setupSecrets();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_streams") return [];
      if (cmd === "youtube_live") return [];
      return null;
    });
    const a = makeCtx();
    a.settings = both;
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, a);
    const b = makeCtx();
    b.settings = both;
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, b);
    // считаем только API-вызовы (setSecret в setup тоже ходит в invoke)
    const api = invokeMock.mock.calls.filter((c) => c[0] === "twitch_streams" || c[0] === "youtube_live");
    expect(api).toHaveLength(2); // twitch + youtube только один раз
  });
});

// ── 2. hass: мусорная температура ────────────────────────────────────────────

describe("аудит: hass — мусорная температура не становится +5°C", () => {
  it("temp=мусор → exec вернул false (фраза уходит дальше), hass_call НЕ вызывался", async () => {
    const ctx = makeCtx();
    ctx.settings = { haUrl: "http://ha:8123" } as Settings;
    await setSecret("haToken", "tok");
    const handled = await hass.exec?.({ kind: "hassClimate", params: { temp: "abc" }, reply: "" }, ctx);
    expect(handled).toBe(false);
    // setSecret в setup тоже ходит в invoke — проверяем именно HA-команды
    const ha = invokeMock.mock.calls.filter((c) => c[0] === "hass_states" || c[0] === "hass_call");
    expect(ha).toHaveLength(0);
  });

  it("temp валиден → set_temperature уходит на термостат с этим значением", async () => {
    const ctx = makeCtx();
    ctx.settings = { haUrl: "http://ha:8123" } as Settings;
    await setSecret("haToken", "tok");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "hass_states") {
        return [{ entity_id: "climate.thermo", domain: "climate", name: "Термостат", state: "22", unit: "°C", friendly_name: "Термостат" }];
      }
      if (cmd === "hass_call") return null;
      return null;
    });
    const handled = await hass.exec?.({ kind: "hassClimate", params: { temp: 22 }, reply: "" }, ctx);
    expect(handled).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith(
      "hass_call",
      expect.objectContaining({ domain: "climate", service: "set_temperature", dataJson: '{"temperature":22}' }),
    );
    expect(ctx.replies[0]).toContain("22°");
  });
});

// ── 3. sysmon: «выключи свет через N минут» ≠ выключение ПК ─────────────────

describe("аудит: sysmon — бытовой объект в отложенном выключении", () => {
  it("«выключи свет через 10 минут» → не delayedPower", () => {
    expect(sysmon.match?.("выключи свет через 10 минут")).toBeNull();
  });
  it("«выключи колонку через 20 минут» → не delayedPower", () => {
    expect(sysmon.match?.("выключи колонку через 20 минут")).toBeNull();
  });
  it("«выключи компьютер через 30 минут» → delayedPower shutdown", () => {
    const i = sysmon.match?.("выключи компьютер через 30 минут");
    expect(i?.kind).toBe("delayedPower");
    expect(i?.params.action).toBe("shutdown");
  });
  it("«перезагрузи через час» (эллипсис из справки) → delayedPower restart", () => {
    const i = sysmon.match?.("перезагрузи через час");
    expect(i?.kind).toBe("delayedPower");
    expect(i?.params.action).toBe("restart");
  });
});

// ── 4. registry: дубликат id — не молча ─────────────────────────────────────

describe("аудит: registry — дубликат id предупреждает", () => {
  it("повторный registerSkill с тем же id пишет console.warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = {
      id: "audit-dup-test",
      name: "x",
      desc: "x",
      kinds: ["auditDupTest"],
      exec: async () => false,
    } as unknown as import("./types").Skill;
    registerSkill(fake);
    registerSkill(fake); // дубль — должен предупредить
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("audit-dup-test"));
    warn.mockRestore();
  });
});

// ── 5. word/excel: имя файла в конце фразы (lookahead fix) ──────────────────

describe("аудит: findFile — имя в конце фразы", () => {
  it("word: «допиши в документе отчёт что взяли кофе» → файл отчет.docx", () => {
    const i = word.match?.("допиши в документе отчёт что взяли кофе");
    expect(i?.kind).toBe("wordWrite");
    expect(i?.params.file).toBe("отчет.docx"); // match() нормализует ё→е
    expect(String(i?.params.text)).toContain("взяли кофе");
  });

  it("excel: «запиши в книге отчёт в ячейку B2 150» → файл отчет.xlsx", () => {
    const i = excel.match?.("запиши в книге отчёт в ячейку B2 150");
    expect(i).not.toBeNull();
    expect(i?.params.file).toBe("отчет.xlsx"); // match() нормализует ё→е
  });
});

// ── 6. util: withTimeout / levenshtein ──────────────────────────────────────

describe("аудит: дефолты хоткеев в settings", () => {
  it("все пять хоткеев имеют дефолты в едином формате ctrl+alt+x", async () => {
    const { loadSettings } = await import("../settings");
    const s = loadSettings();
    const ids = ["hotkeyWindow", "hotkeyMute", "hotkeyDictation", "hotkeySettings", "hotkeyChat"] as const;
    for (const id of ids) {
      expect(s[id]).toMatch(/^(ctrl|alt|shift|super|cmd|control\+alt\+[a-z0-9]+|[a-z]+\+[a-z0-9]+)+$/);
      expect(s[id]).toContain("+");
    }
    expect(s.hotkeyWindow).toBe("ctrl+alt+a");
    expect(s.hotkeyMute).toBe("ctrl+alt+m");
    expect(s.hotkeyDictation).toBe("ctrl+alt+d");
    expect(s.hotkeySettings).toBe("ctrl+alt+s");
    expect(s.hotkeyChat).toBe("ctrl+alt+q");
  });
});

describe("аудит: util.ts (единые withTimeout/levenshtein)", () => {
  it("withTimeout отклоняется по истечении ms", async () => {
    vi.useFakeTimers();
    const p = withTimeout(new Promise(() => {}), 50, "зависло");
    const assertion = expect(p).rejects.toThrow("зависло");
    vi.advanceTimersByTime(60);
    await assertion;
    vi.useRealTimers();
  });

  it("withTimeout успевает за быстрый промис", async () => {
    await expect(withTimeout(Promise.resolve(42), 100, "поздно")).resolves.toBe(42);
  });

  it("levenshtein: базовые дистанции", () => {
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("кот", "кот")).toBe(0);
    expect(levenshtein("кот", "код")).toBe(1);
    expect(levenshtein("блокнот", "блокот")).toBe(1);
  });
});
