/**
 * Этап 28: телефон-компаньон V1 — «найди телефон».
 * Остальное (звонки, СМС, экран, тапы, зеркало, статус, батарея) уже было
 * в ядре (этап 1) и пульте (этап 10) — не дублируем. Полноценное приложение
 * на телефоне (push, удалённый ответ) — отдельный проект, отмечено в плане.
 * «Где телефон» работает только по USB (adb) — честно говорим об этом.
 * Максимальное логирование: companion:find (шаги или причина).
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "companion",
  get name() { return L("Найди телефон", "Find my phone"); },
  get desc() {
    return L(
      "«найди телефон» / «где телефон» — экран + звук на телефоне по USB",
      "«find my phone» / «where's my phone» — screen + sound on the phone via USB",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    if (/^(найди|поищи|где)\s+(мой\s+)?телефон$/.test(t)) {
      return { kind: "phoneFind", params: {}, reply: "" };
    }
    if (/^(find (my )?phone|where('s| is) (my )?phone( at)?)$/.test(t)) {
      return { kind: "phoneFind", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "phoneFind {}",
      get desc() { return L("найти телефон: разбудить экран и запустить звук (по USB)", "find the phone: wake the screen and play a sound (via USB)"); },
    },
  ],
  kinds: ["phoneFind"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "phoneFind") return false;
    ctx.typing(true);
    try {
      const msg = await invoke<string>("phone_find", { serial: ctx.settings.phoneSerial || null });
      ctx.logChat("artus", L(`Найди телефон: ${msg}`, `Find my phone: ${msg}`), true, "companion:find");
      ctx.reply(`${L("Телефон нашла", "Found the phone")}: ${msg}.`, "ok", L("Телефон звенит", "The phone is ringing"));
    } catch (e) {
      ctx.typing(false);
      ctx.logChat("artus", L(`Найди телефон: не удалось (${e})`, `Find my phone: failed (${e})`), false, "companion:find");
      ctx.reply(String(e), "");
    }
    return true;
  },
};

registerSkill(skill);
