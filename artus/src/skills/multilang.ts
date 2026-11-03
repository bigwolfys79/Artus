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
import { L, resetLangCache, applyStaticI18n, syncBackendLang } from "../i18n";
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

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "multilang",
  get name() { return L("Язык ответов", "Answer language"); },
  get desc() {
    return L(
      "«говори по-английски» / «говори по-русски» — язык ответов и озвучки",
      "«speak English» / «speak Russian» — the language of answers and voice",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    if (/^(говори|отвечай)\s+как\s+(обычно|раньше|прежде)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "" }, reply: "" };
    }
    // английские команды переключения (этап 33)
    if (/^(switch to (english|english interface)|speak english|answer in english)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "English" }, reply: "" };
    }
    if (/^(switch to (russian|russian interface)|speak russian|answer in russian|switch back to russian)$/.test(t)) {
      return { kind: "answerLang", params: { lang: "" }, reply: "" };
    }
    const m = t.match(/^(?:говори|отвечай)\s+по-([а-я]+)$/);
    if (m) {
      const found = LANGS.find(([re]) => re.test(m[1]));
      if (found) return { kind: "answerLang", params: { lang: found[1] }, reply: "" };
    }
    // «переключись на английский» — и шёпот-whisper «на английский» без первого слова
    const m2 = t.match(/^(?:переключи(?:сь|ть(?:ся)?)?\s+на|на)\s+([а-я]+)$/);
    if (m2) {
      const found = LANGS.find(([re]) => re.test(m2[1]));
      if (found) return { kind: "answerLang", params: { lang: found[1] }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "answerLang {lang}",
      get desc() {
        return L(
          'сменить язык ответов: lang — "English"|"German"|…, пусто — снова русский',
          'change the answer language: lang — "English"|"German"|…, empty — Russian again',
        );
      },
    },
  ],
  kinds: ["answerLang"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "answerLang") return false;
    const lang = String(intent.params.lang ?? "").trim();
    const old = ctx.settings.answerLang;
    ctx.settings.answerLang = lang;
    // этап 33/34: переключение языка — ВСЕГДА полный свитч (голос + интерфейс
    // + команды): пользователь просит «переключись на английский» целиком
    if (lang === "English" || lang === "en") ctx.settings.uiLang = "en";
    else if (lang === "" || lang === "Russian" || lang === "ru") ctx.settings.uiLang = "ru";
    resetLangCache();
    syncBackendLang(); // пользовательские строки Rust-команд — на новом языке
    applyStaticI18n();
    setState("idle");
    void emit("ui-lang").catch(() => {});
    saveSettings(ctx.settings);
    ctx.logChat(
      "artus",
      L(
        `Язык: ${old || "русский"} → ${lang || "русский"}, интерфейс: ${ctx.settings.uiLang}`,
        `Language: ${old || "Russian"} → ${lang || "Russian"}, interface: ${ctx.settings.uiLang}`,
      ),
      true,
      "multilang:lang",
    );
    if (!lang) {
      ctx.reply(L("Снова говорю по-русски.", "Speaking Russian again."), "ok", L("Снова говорю по-русски", "Speaking Russian again"));
      return true;
    }
    const chat = L(
      `Теперь отвечаю на ${lang}. Скажите «говори по-русски», чтобы вернуть.`,
      `I will now answer in ${lang}. Say «speak Russian» to switch back.`,
    );
    const spoken = CONFIRM[lang] ?? `I will answer in ${lang}.`;
    if (ctx.settings.uiLang === "en") {
      // интерфейс уже на английском — подтверждение тоже на английском
      ctx.reply(L("Снова говорю по-русски.", `I will now answer in English. Say «speak Russian» to switch back.`), "ok", spoken);
      return true;
    }
    ctx.reply(chat, "ok", spoken);
    return true;
  },
};

registerSkill(skill);
