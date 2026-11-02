/**
 * Этап 11: пользовательские навыки TOML-файлами.
 * `%APPDATA%\com.bigwo.artus\skills\*.toml` → фразы-триггеры + шаги каталога.
 * Читаются Rust'ом (skills.rs), здесь превращаются в матчеры и цепочки.
 * Незнакомое действие в шаге — навык не регистрируется, ошибка видна в ⚙.
 */

import { invoke } from "@tauri-apps/api/core";
import { CORE_ACTIONS, type Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill, skillActions, unregisterByPrefix } from "./registry";
import { stepToIntent } from "./userCommands";
import type { Skill } from "./types";

interface TomlSkillFile {
  file: string;
  name?: string;
  phrases?: string[];
  steps?: { action: string; args?: Record<string, unknown>; confirm?: boolean }[];
  disabled?: boolean;
  error?: string;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?;:]+/g, "").replace(/\s+/g, " ").trim();
}

function lev(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m || !n) return m + n;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

function knownAction(a: string): boolean {
  return CORE_ACTIONS.has(a) || skillActions().has(a);
}

/** Прочитать папку навыков и зарегистрировать каждый валидный. */
export async function reloadTomlSkills(): Promise<{ ok: number; errors: string[] }> {
  unregisterByPrefix("toml:");
  const files = await invoke<TomlSkillFile[]>("skills_list").catch(() => []);
  const errors: string[] = [];
  let ok = 0;
  for (const f of files) {
    if (f.error) {
      errors.push(`${f.file}: ${f.error}`);
      continue;
    }
    if (f.disabled) continue;
    const phrases = (f.phrases ?? []).map(norm).filter(Boolean);
    const steps = (f.steps ?? []).map((s) => stepToIntent(s, f.name ?? f.file)).filter(Boolean) as Intent[];
    if (!phrases.length || !steps.length) {
      errors.push(L(`${f.file}: нет фраз или ни один шаг не распознан`, `${f.file}: no phrases or no step recognized`));
      continue;
    }
    const bad = (f.steps ?? []).filter((s) => !knownAction(String(s.action))).map((s) => s.action);
    if (bad.length) {
      errors.push(L(`${f.file}: неизвестные действия ${[...new Set(bad)].join(", ")}`, `${f.file}: unknown actions ${[...new Set(bad)].join(", ")}`));
      continue;
    }
    const skill: Skill = {
      id: `toml:${f.file}`,
      name: f.name ?? f.file,
      get desc() {
        return L(
          `навык из ${f.file}: ${f.steps?.map((s) => s.action).join(" → ") ?? ""}`,
          `skill from ${f.file}: ${f.steps?.map((s) => s.action).join(" → ") ?? ""}`,
        );
      },
      match(text: string): Intent | null {
        const t = norm(text);
        const intent: Intent = {
          kind: "chain",
          params: { label: f.name ?? f.file },
          steps,
          reply: "",
        };
        for (const p of phrases) {
          if (t === p) return intent;
          // нечёткое совпадение только для фраз от 6 символов — как в userCommands
          const tol = p.length > 20 ? 3 : p.length > 12 ? 2 : 1;
          if (p.length >= 6 && lev(p, t) <= tol) return intent;
          if (p.split(" ").length >= 2 && p.length >= 6 && t.includes(p)) return intent;
        }
        return null;
      },
    };
    registerSkill(skill);
    ok++;
  }
  return { ok, errors };
}

/** Список файлов навыков — для настроек (⚙). */
export async function listTomlSkills(): Promise<TomlSkillFile[]> {
  return invoke<TomlSkillFile[]>("skills_list").catch(() => []);
}
