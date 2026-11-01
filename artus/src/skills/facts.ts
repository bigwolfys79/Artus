/**
 * Этап 5: постоянная память — «Артус, запомни…» / «что ты помнишь про …».
 * Факты живут в facts.jsonl (Rust: facts.rs) и подкладываются в промт LLM,
 * чтобы умный режим тоже помнил контекст между сессиями.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface Fact { text: string; tags?: string[]; ts?: number; score?: number; idx?: number }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?;:]+$/g, "").trim();
}

const skill: Skill = {
  id: "facts",
  name: "Постоянная память",
  desc: "«запомни …» / «что ты помнишь про …» — факты между сессиями",

  match(text: string): Intent | null {
    const t = norm(text);
    let m = t.match(/^(?:запомни|запиши себе)\s+(?:что\s+)?(.+)$/);
    // «запомни команду …» — территория модуля своих команд, не перехватываем
    if (m && !/^команд/.test(m[1])) {
      return { kind: "remember", params: { text: m[1] }, reply: "" };
    }
    if (/^(что ты помнишь|что ты запомнил|что в памяти|покажи память|сколько всего.*запомнил)/.test(t)) {
      return { kind: "recall", params: { query: "", all: true }, reply: "" };
    }
    if (/^(забудь всё,? что запомнил|очисти память|сотри память|забудь факты)/.test(t)) {
      return { kind: "forgetFacts", params: {}, reply: "" };
    }
    m = t.match(/^(?:вспомни|напомни(?: мне)? про)\s+(.+)$/);
    if (m) {
      return { kind: "recall", params: { query: m[1] }, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "remember {text}", desc: "запомнить факт НАВСЕГДА (между разговорами): «запомни, что …»" },
    { sig: "recall {query}", desc: "вспомнить из постоянной памяти: что пользователь просил запомнить" },
    { sig: "forgetFacts {}", desc: "очистить постоянную память (все запомненные факты)", dangerous: true },
  ],
  kinds: ["remember", "recall", "forgetFacts"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "remember": {
        const text = String(intent.params.text ?? "").trim();
        if (!text) return false;
        await invoke("facts_append", { text, tags: null });
        ctx.reply(`Запомнил: «${text}». Скажите «что ты помнишь про …» — напомню.`, "ok", "Запомнил");
        return true;
      }
      case "recall": {
        const query = String(intent.params.query ?? "").trim();
        if (intent.params.all) {
          const count = await invoke<number>("facts_count").catch(() => 0);
          if (!count) {
            ctx.reply("Постоянная память пуста. Скажите «запомни …» — сохраню.", "");
          } else {
            const facts = await invoke<Fact[]>("facts_list");
            ctx.addMsg(
              "artus",
              `В памяти ${count} фактов:\n\n${facts.slice(0, 15).map((f) => `• ${f.text}`).join("\n")}`,
              "ok",
            );
            ctx.reply("", "ok", `В памяти ${count} фактов`);
          }
          return true;
        }
        if (!query) return false;
        const hits = await invoke<Fact[]>("facts_search", { query, limit: 3 }).catch(() => []);
        if (!hits.length) {
          ctx.reply("Про это ничего не помню. Скажите «запомни …» — сохраню.", "");
        } else {
          ctx.reply(`Помню: ${hits.map((h) => h.text).join(" • ")}`, "ok");
        }
        return true;
      }
      case "forgetFacts": {
        if (await ctx.askConfirm("Стереть ВСЮ постоянную память (все факты)?")) {
          await invoke("facts_clear");
          ctx.reply("Постоянная память очищена.", "ok", "Память очищена");
        }
        return true;
      }
      default:
        return false;
    }
  },

  /** Топ фактов — в системный промт LLM. */
  promptBlock(): Promise<string> {
    // кэш на 20 секунд: facts.jsonl читается редко, но на каждую фразу не надо.
    // Кэшируем сам промис: раньше при истечении несколько параллельных вызовов
    // каждый дёргал facts_list (гонка кэша с результатом).
    if (!cache || Date.now() - cache.at > 20_000) {
      cache = { at: Date.now(), facts: invoke<Fact[]>("facts_list").catch(() => []) };
    }
    return cache.facts.then((facts) => {
      if (!facts.length) return "";
      const lines = facts.slice(0, 8).map((f) => `  - ${f.text}`).join("\n");
      return `Постоянная память (пользователь просил запомнить; инструмент recall ищет точнее):\n${lines}`;
    });
  },
};

let cache: { at: number; facts: Promise<Fact[]> } | null = null;

registerSkill(skill);
