/**
 * Этап 5: постоянная память — «Артус, запомни…» / «что ты помнишь про …».
 * Факты живут в facts.jsonl (Rust: facts.rs) и подкладываются в промт LLM,
 * чтобы умный режим тоже помнил контекст между сессиями.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L, getLang } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface Fact { text: string; tags?: string[]; ts?: number; score?: number; idx?: number }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?;:]+$/g, "").trim();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "facts",
  get name() { return L("Постоянная память", "Long-term memory"); },
  get desc() {
    return L(
      "«запомни …» / «что ты помнишь про …» — факты между сессиями",
      "«remember …» / «what do you remember about …» — facts across sessions",
    );
  },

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
    // английские команды (этап 33)
    m = t.match(/^(?:remember|note down)(?: that)?\s+(.+)$/);
    if (m && !/^the command|^command/.test(m[1])) {
      return { kind: "remember", params: { text: m[1] }, reply: "" };
    }
    if (/^(what do you remember|what'?s in (your )?memory|show (your )?memory)$/.test(t)) {
      return { kind: "recall", params: { query: "", all: true }, reply: "" };
    }
    if (/^(forget everything|clear (your )?memory|wipe (your )?memory)$/.test(t)) {
      return { kind: "forgetFacts", params: {}, reply: "" };
    }
    m = t.match(/^(?:recall|remind me (about|of)) (.+)$/);
    if (m) {
      return { kind: "recall", params: { query: m[2] }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "remember {text}",
      get desc() {
        return L(
          "запомнить факт НАВСЕГДА (между разговорами): «запомни, что …»",
          "remember a fact FOREVER (across conversations): «remember that …»",
        );
      },
    },
    {
      sig: "recall {query}",
      get desc() {
        return L(
          "вспомнить из постоянной памяти: что пользователь просил запомнить",
          "recall from long-term memory: what the user asked to remember",
        );
      },
    },
    {
      sig: "forgetFacts {}",
      get desc() {
        return L(
          "очистить постоянную память (все запомненные факты)",
          "clear long-term memory (all remembered facts)",
        );
      },
      dangerous: true,
    },
  ],
  kinds: ["remember", "recall", "forgetFacts"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "remember": {
        const text = String(intent.params.text ?? "").trim();
        if (!text) return false;
        await invoke("facts_append", { text, tags: null });
        ctx.reply(L(`Запомнил: «${text}». Скажите «что ты помнишь про …» — напомню.`, `Remembered: «${text}». Say «what do you remember about …» and I will recall it.`), "ok", L("Запомнил", "Remembered"));
        return true;
      }
      case "recall": {
        const query = String(intent.params.query ?? "").trim();
        if (intent.params.all) {
          const count = await invoke<number>("facts_count").catch(() => 0);
          if (!count) {
            ctx.reply(L("Постоянная память пуста. Скажите «запомни …» — сохраню.", "Long-term memory is empty. Say «remember …» and I will store it."), "");
          } else {
            const facts = await invoke<Fact[]>("facts_list");
            ctx.addMsg(
              "artus",
              `${L("В памяти", "In memory")} ${count} ${L("фактов", "facts")}:\n\n${facts.slice(0, 15).map((f) => `• ${f.text}`).join("\n")}`,
              "ok",
            );
            ctx.reply("", "ok", `${count} ${L("фактов в памяти", "facts in memory")}`);
          }
          return true;
        }
        if (!query) return false;
        const hits = await invoke<Fact[]>("facts_search", { query, limit: 3 }).catch(() => []);
        if (!hits.length) {
          ctx.reply(L("Про это ничего не помню. Скажите «запомни …» — сохраню.", "I do not remember anything about that. Say «remember …» and I will store it."), "");
        } else {
          ctx.reply(`${L("Помню", "I remember")}: ${hits.map((h) => h.text).join(" • ")}`, "ok");
        }
        return true;
      }
      case "forgetFacts": {
        if (await ctx.askConfirm(L("Стереть ВСЮ постоянную память (все факты)?", "Erase ALL long-term memory (every fact)?"))) {
          await invoke("facts_clear");
          ctx.reply(L("Постоянная память очищена.", "Long-term memory cleared."), "ok", L("Память очищена", "Memory cleared"));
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
      return getLang() === "en"
        ? `Long-term memory (the user asked to remember; the recall tool searches more precisely):\n${lines}`
        : `Постоянная память (пользователь просил запомнить; инструмент recall ищет точнее):\n${lines}`;
    });
  },
};

let cache: { at: number; facts: Promise<Fact[]> } | null = null;

registerSkill(skill);
