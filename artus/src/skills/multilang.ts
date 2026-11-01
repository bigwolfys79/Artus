/**
 * Этап 32: мультиязычность — «говори по-английски» / «говори по-русски».
 * Меняет setting answerLang: LLM отвечает на выбранном языке (строка в
 * системном промте, llm.ts), озвучка — системным голосом языка
 * (silero/piper только русские, tts.ts это обходит). Переключение
 * подтверждается ГОЛОСОМ на новом языке — сразу слышно, что сработало.
 * Перевод на лету — этапы 15/24, whisper.cpp и так мультиязычен.
 * Максимальное логирование: multilang:lang (старое → новое).
 */

import { emit } from "@tauri-apps/api/event";
import type { Intent } from "../brain";
import { setState } from "../core";
import { saveSettings } from "../settings";
import { resetLangCache, applyStaticI18n } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

/** Слово в фразе → англ. имя языка; "" = снова по-русски. */
const LANGS: [RegExp, string][] = [
  [/русск/, ""],
  [/английск|инглиш/, "English"],
  [/немец/, "German"],
  [/французск/, "French"],
  [/испанск/, "Spanish"],
  [/итальянск/, "Italian"],
  [/китайск/, "Chinese"],
  [/японск/, "Japanese"],
  [/турецк/, "Turkish"],
  [/украинск/, "Ukrainian"],
  [/польск/, "Polish"],
];

/** Подтверждение на самом языке — сразу слышно переключение. */
const CONFIRM: Record<string, string> = {
  English: "I will answer in English from now on.",
  German: "Ich antworte jetzt auf Deutsch.",
  French: "Je répondrai en français maintenant.",
  Spanish: "Responderé en español a partir de ahora.",
  Italian: "D'ora in poi risponderò in italiano.",
  Chinese: "以后我会用中文回答。",
  Japanese: "今後は日本語でお答えします。",
  Turkish: "Bundan sonra Türkçe yanıt vereceğim.",
  Ukrainian: "Надалі відповім українською.",
  Polish: "Od teraz będę odpowiadać po polsku.",
};

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

const skill: Skill = {
  id: "multilang",
  name: "Язык ответов",
  desc: "«говори по-английски» / «говори по-русски» — язык ответов и озвучки",

  match(text: string): Intent | null {
    const t = norm(text);
    if (/^(говори|отвечай)\s+как\s+(обычно|раньше|прежде)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "" }, reply: "" };
    }
    // английские команды переключения (этап 33)
    if (/^(switch to (english|english interface)|speak english|answer in english)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "English", ui: true }, reply: "" };
    }
    if (/^(switch to (russian|russian interface)|speak russian|answer in russian|switch back to russian)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "", ui: true }, reply: "" };
    }
    const m = t.match(/^(?:говори|отвечай)\s+по-([а-я]+)$/);
    if (m) {
      const found = LANGS.find(([re]) => re.test(m[1]));
      if (found) return { kind: "answerLang", params: { lang: found[1] }, reply: "" };
    }
    // «переключись на английский/русский» — интерфейс + команды + ответы разом
    const m2 = t.match(/^переключи(?:сь|ть(?:ся)?)?\s+на\s+([а-я]+)$/);
    if (m2) {
      const found = LANGS.find(([re]) => re.test(m2[1]));
      if (found) return { kind: "answerLang", params: { lang: found[1], ui: true }, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "answerLang {lang}", desc: 'сменить язык ответов: lang — "English"|"German"|…, пусто — снова русский' },
  ],
  kinds: ["answerLang"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "answerLang") return false;
    const lang = String(intent.params.lang ?? "").trim();
    const ui = Boolean(intent.params.ui); // переключение через en-команду — меняем и язык интерфейса
    const old = ctx.settings.answerLang;
    ctx.settings.answerLang = lang;
    if (ui) {
      // этап 33: язык интерфейса/команд следует за переключением
      ctx.settings.uiLang = lang === "English" || lang === "en" ? "en" : lang === "" ? "ru" : ctx.settings.uiLang;
      resetLangCache();
      // обновить оверлей/кнопки/статус СРАЗУ (не после перезапуска)
      applyStaticI18n();
      setState("idle");
      // окна настроек/справки тоже перерисовывают статические тексты
      void emit("ui-lang").catch(() => {});
    }
    saveSettings(ctx.settings);
    ctx.logChat(
      "artus",
      `Язык ответов: ${old || "русский"} → ${lang || "русский"}${ui ? `, интерфейс: ${ctx.settings.uiLang}` : ""}`,
      true,
      "multilang:lang",
    );
    if (!lang) {
      ctx.reply("Снова говорю по-русски.", "ok", "Снова говорю по-русски");
      return true;
    }
    const chat = `Теперь отвечаю на ${lang}. Скажите «говори по-русски», чтобы вернуть.`;
    const spoken = CONFIRM[lang] ?? `I will answer in ${lang}.`;
    if (ctx.settings.uiLang === "en") {
      // интерфейс уже на английском — подтверждение тоже на английском
      ctx.reply("I will now answer in English. Say «говори по-русски» to switch back.", "ok", spoken);
      return true;
    }
    ctx.reply(chat, "ok", spoken);
    return true;
  },
};

registerSkill(skill);
