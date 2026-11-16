/**
 * Страховка от «скилл написан, но не добавлен в index.ts» (реальный случай:
 * mail и streams забыли импортировать — в ⚙ их не было, команды молчали).
 * index.ts импортирует все модули; реестр после него обязан содержать КАЖДЫЙ
 * скилл-файл, кроме служебных (chains — только exec, types/registry/index — не скиллы).
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, basename } from "node:path";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

import { allSkills } from "./registry";
import "./index";

describe("registry — все скиллы зарегистрированы", () => {
  it("каждый файл src/skills/*.ts (кроме служебных) отзывается в allSkills()", () => {
    const dir = resolve(process.cwd(), "src/skills");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    // не-скиллы: реестр, типы, сборка, вынесенные матчера, загрузчик TOML
    // (томл-навыки регистрируются в рантайме через reloadTomlSkills)
    const NOT_SKILLS = new Set(["registry.ts", "types.ts", "index.ts", "webanswer-match.ts", "tomlSkills.ts"]);
    const ids = new Set(allSkills().map((s) => s.id));

    const missing: string[] = [];
    for (const f of files) {
      if (NOT_SKILLS.has(f)) continue;
      const src = readFileSync(resolve(dir, f), "utf8");
      // файл является скиллом, если он вызывает registerSkill
      if (!src.includes("registerSkill(")) continue;
      const idMatch = src.match(/id:\s*"([^"]+)"/);
      const id = idMatch?.[1] ?? basename(f, ".ts");
      if (!ids.has(id)) missing.push(`${f} (id "${id}")`);
    }
    // chains — исполнитель без match, но тоже должен быть в реестре
    expect(missing).toEqual([]);
    expect(ids.has("mail")).toBe(true);
    expect(ids.has("streams")).toBe(true);
    expect(ids.has("chains")).toBe(true);
  });

  it("порядок в реестре = порядок импортов index.ts: radio РАНЬШЕ musiclib (иначе «включи радио …» уходит в закладки, а не в каталог)", () => {
    // регрессия этапа 40: radio.ts импортировал loadRadio из musiclib.ts —
    // циклическая загрузка регистрировала musiclib раньше radio, и matcher
    // каталога радиостанций молчал. Зависимости нельзя нагружать скиллами,
    // которые обязаны стоять позже.
    const order = allSkills().map((s) => s.id);
    expect(order.indexOf("radio")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("radio")).toBeLessThan(order.indexOf("musiclib"));
    expect(order.indexOf("radio")).toBeLessThan(order.indexOf("ytplay"));
  });
});
