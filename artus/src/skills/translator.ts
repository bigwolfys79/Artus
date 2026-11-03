/**
 * Этап 24: переводчик с явным текстом — «переведи привет на английский».
 * Выделенный текст — территория screen.ts (translateSelected), буфер — тоже
 * там (clipboardTranslate); здесь только фразы с текстом во фразе.
 * Перевод — локальная модель (llmText из screen.ts), полностью офлайн.
 * Единицы/валюты не дублируем: валюты — webanswer (currencyRate),
 * конвертацию величин и математику LLM-чат уже умеет.
 * Максимальное логирование: translator:translate (длина, язык, ошибка).
 */

import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import { llmText } from "./screen";

/** Слово языка → язык для промта; пусто — не нашли. */
function langName(word: string): string {
  const w = word.toLowerCase();
  if (/^англ/.test(w)) return "English";
  if (/^русск/.test(w)) return "Russian";
  if (/^китайск/.test(w)) return "Chinese";
  if (/^немец/.test(w)) return "German";
  if (/^французск/.test(w)) return "French";
  if (/^испанск/.test(w)) return "Spanish";
  if (/^итальянск/.test(w)) return "Italian";
  if (/^турецк/.test(w)) return "Turkish";
  if (/^японск/.test(w)) return "Japanese";
  if (/^украинск/.test(w)) return "Ukrainian";
  if (/^казахск/.test(w)) return "Kazakh";
  if (/^беларусск|белорусск/.test(w)) return "Belarusian";
  return word;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "translator",
  name: "Переводчик",
  desc: "«переведи привет на английский» — офлайн, локальной моделью",

  match(text: string): Intent | null {
    const t = norm(text);
    // «выделенное» и «буфер» — screen.ts, не перехватываем
    if (/выделенн|буфер|selection|clipboard/.test(t)) return null;
    let m = t.match(/^переведи\s+(.+?)\s+на\s+([а-яa-z]+)\s*$/);
    if (m && m[1].trim() && m[2]) {
      return { kind: "translateText", params: { text: m[1].trim(), lang: langName(m[2]) }, reply: "" };
    }
    m = t.match(/^переведи\s+(.+)$/);
    if (m && m[1].trim()) {
      // без «на X» — авто: русский → английский, иначе → русский
      return { kind: "translateText", params: { text: m[1].trim(), lang: "" }, reply: "" };
    }
    // английские команды (этап 33): «translate привет into English»
    m = t.match(/^translate\s+(.+?)(?:\s+(?:into|to)\s+([a-z]+))?$/);
    if (m && m[1].trim()) {
      const lang = m[2] ? m[2].charAt(0).toUpperCase() + m[2].slice(1) : "";
      return { kind: "translateText", params: { text: m[1].trim(), lang }, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "translate {text, lang}", desc: "перевести текст локальной моделью: text — что перевести, lang — язык (пусто — авто)" },
  ],
  kinds: ["translateText"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "translateText") return false;
    const text = String(intent.params.text ?? "").trim();
    const lang = String(intent.params.lang ?? "").trim();
    if (!text) return false;
    ctx.typing(true);
    ctx.logChat("artus", `Перевод: ${text.length} симв. → ${lang || "авто"}`, true, "translator:translate");
    try {
      const answer = await llmText(
        [
          "Ты переводчик. Твой ответ — ТОЛЬКО перевод, одна строка, без пояснений и без кавычек.",
          lang ? `Целевой язык: ${lang}.` : "Если текст на русском — переведи на английский, иначе на русский.",
          "Возврат исходника вместо перевода — ошибка.",
        ].join(" "),
        // текст в кавычках-ограничителях: модель принимает его за команду себе
        `Текст: «${text}»`,
        ctx,
      );
      ctx.typing(false);
      if (!answer.trim()) {
        ctx.reply(L("Перевод не удался — модель вернула пусто.", "Translation failed — the model returned nothing."), "");
        return true;
      }
      ctx.reply(answer, "ok", answer);
    } catch (e) {
      ctx.typing(false);
      ctx.logChat("artus", `Перевод: ошибка (${e})`, false, "translator:translate");
      ctx.reply(`${L("Перевод не удался", "Translation failed")}: ${e}`, "error");
    }
    return true;
  },
};

registerSkill(skill);
