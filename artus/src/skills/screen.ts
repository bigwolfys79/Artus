/**
 * Этап 15: контекст экрана — «что на экране», «прочитай выделенное»,
 * «переведи выделенное», «объясни выделенное».
 * Два механизма:
 *  • экран целиком: скриншот (pc.rs capture_png) → Windows.Media.Ocr (WinRT
 *    из PowerShell 5.1, офлайн, без зависимостей) → текст → LLM по запросу;
 *  • выделенный текст: inputctl.read_selected — сохранить буфер → Ctrl+C в
 *    активное окно → прочитать → восстановить буфер (универсально для всех
 *    приложений; UIA TextPattern отброшен — поддерживается не везде).
 * Максимальное логирование: screen:ocr, screen:selected (включая судьбу
 * буфера), screen:llm — запрос/ошибка.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { loadSettings } from "../settings";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface SelectedResult { text: string; restored: boolean }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

/** Ограничение времени ожидания LLM — зависший движок не должен вешать skill. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e); },
    );
  });
}

/** Вопрос локальной модели по тексту (паттерн summarize из browser.ts).
 *  export — для translator.ts (этап 24). */
export async function llmText(system: string, phrase: string, ctx: SkillContext): Promise<string> {
  const s = loadSettings();
  ctx.logChat("artus", `LLM по экрану: запрос (${phrase.slice(0, 60)})`, true, "screen:llm");
  const dec = await withTimeout(
    invoke<{ action: string; text?: string }>("llm_decide", {
      engine: s.llmEngine ?? "builtin",
      model: s.llmModel,
      schema: JSON.stringify({
        type: "object",
        properties: {
          action: { type: "string", enum: ["chat"] },
          text: { type: "string" },
        },
        required: ["action"],
      }),
      system,
      history: [],
      phrase,
    }),
    120_000,
    "LLM не ответила за 120 секунд",
  );
  const out = dec.text ?? "";
  ctx.logChat("artus", `LLM по экрану: ответ (${out.length} симв.)`, true, "screen:llm");
  return out;
}

/** Выделенный текст: прочитать + залогировать судьбу буфера. null = пусто. */
async function getSelected(ctx: SkillContext): Promise<SelectedResult | null> {
  let r: SelectedResult;
  try {
    r = await invoke<SelectedResult>("read_selected");
  } catch (e) {
    ctx.logChat("artus", `Выделенный текст: Ctrl+C не удался (${e})`, false, "screen:selected");
    ctx.reply("Не смог прочитать выделение — попробуйте ещё раз.", "error");
    return null;
  }
  if (!r.text.trim()) {
    ctx.logChat("artus", "Выделенный текст: буфер пуст после Ctrl+C — ничего не выделено", true, "screen:selected");
    ctx.reply(L("Ничего не выделено. Выделите текст и повторите.", "Nothing selected. Select some text and try again."), "");
    return null;
  }
  ctx.logChat(
    "artus",
    `Выделенный текст: ${r.text.length} симв., буфер ${r.restored ? "восстановлен" : "восстановить не удалось (старое было не текстом)"}`,
    true,
    "screen:selected",
  );
  if (!r.restored) {
    ctx.addMsg("artus", L("⚠ Старое содержимое буфера было не текстом — восстановить его не удалось.", "⚠ The previous clipboard content was not text — could not restore it."));
  }
  return r;
}

const skill: Skill = {
  id: "screen",
  name: "Контекст экрана",
  desc: "«что на экране», «прочитай/переведи/объясни выделенное» — OCR и буфер",

  match(text: string): Intent | null {
    const t = norm(text);
    if (/^(что (сейчас )?на экране|что на мониторе|что тут написано|что здесь написано|прочитай экран)$/.test(t)) {
      return { kind: "screenText", params: {}, reply: "" };
    }
    // английские команды (этап 33): «what's on the screen» — ниже, рядом с буфером
    if (/^(прочитай выделенн[а-яё]*|что выделено|прочитай выделение)$/.test(t)) {
      return { kind: "readSelected", params: {}, reply: "" };
    }
    let m = t.match(/^переведи выделенн[а-яё]*(?:\s+на\s+(\S+))?$/);
    if (m) return { kind: "translateSelected", params: { lang: m[1] ?? "" }, reply: "" };
    if (/^(объясни выделенн[а-яё]*|что такое выделенн[а-яё]*|что значит выделенн[а-яё]*)$/.test(t)) {
      return { kind: "explainSelected", params: {}, reply: "" };
    }
    // буфер обмена (этап 25): «что я скопировал», «перескажи/переведи/объясни буфер»
    // («что в буфере» — ядро clipboardRead; «скопируй X» — clipboardWrite)
    if (/^(что я скопировал|что у меня в буфере|покажи буфер)$/.test(t)) {
      return { kind: "clipboardShow", params: {}, reply: "" };
    }
    // английские команды (этап 33)
    if (/^(what did i copy|what'?s (in|on) (the|my) clipboard|show (the )?clipboard)$/.test(t)) {
      return { kind: "clipboardShow", params: {}, reply: "" };
    }
    if (/^(read|show) (the )?screen$/.test(t)) {
      return { kind: "screenText", params: {}, reply: "" };
    }
    if (/^(read (the )?(selection|selected( text)?)|what'?s selected)$/.test(t)) {
      return { kind: "readSelected", params: {}, reply: "" };
    }
    m = t.match(/^translate (the )?(selection|selected( text)?)( into| to)? (english|russian|german|french|spanish|italian|chinese|japanese|turkish|ukrainian|polish)?$/);
    if (m) {
      const langMap: Record<string, string> = { english: "English", russian: "Russian", german: "German", french: "French", spanish: "Spanish", italian: "Italian", chinese: "Chinese", japanese: "Japanese", turkish: "Turkish", ukrainian: "Ukrainian", polish: "Polish" };
      return { kind: "translateSelected", params: { lang: m[5] ? langMap[m[5]] ?? "" : "" }, reply: "" };
    }
    if (/^(explain (the )?(selection|selected( text)?)|what (does the )?selected (text )?mean)$/.test(t)) {
      return { kind: "explainSelected", params: {}, reply: "" };
    }
    m = t.match(/^(?:summarize|recap|brief me on) (the )?clipboard$/);
    if (m) return { kind: "clipboardSummary", params: {}, reply: "" };
    m = t.match(/^translate (the )?clipboard( into| to)? (english|russian|german|french|spanish|italian|chinese|japanese|turkish|ukrainian|polish)?$/);
    if (m) return { kind: "clipboardTranslate", params: { lang: m[3] ? m[3].charAt(0).toUpperCase() + m[3].slice(1) : "" }, reply: "" };
    if (/^explain (the )?clipboard$/.test(t)) {
      return { kind: "clipboardExplain", params: {}, reply: "" };
    }
    m = t.match(/^(?:перескажи|суммируй|кратко|о чём)\s+(?:из\s+)?буфер[а-яё]*$/);
    if (m) return { kind: "clipboardSummary", params: {}, reply: "" };
    m = t.match(/^переведи\s+(?:из\s+)?буфер[а-яё]*(?:\s+на\s+(\S+))?$/);
    if (m) return { kind: "clipboardTranslate", params: { lang: m[1] ?? "" }, reply: "" };
    if (/^(объясни|что это)\s+(?:из\s+)?буфер[а-яё]*$/.test(t)) {
      return { kind: "clipboardExplain", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "screenText {}", desc: "что сейчас на экране: скриншот → OCR → описание" },
    { sig: "readSelected {}", desc: "прочитать выделенный пользователем текст в активном окне" },
    { sig: "translateSelected {lang}", desc: "перевести выделенный текст (lang — необязательно, иначе авто)" },
    { sig: "explainSelected {}", desc: "объяснить выделенный текст простыми словами" },
    { sig: "clipboardSummary {}", desc: "пересказать текст из буфера обмена" },
    { sig: "clipboardTranslate {lang}", desc: "перевести текст из буфера обмена" },
    { sig: "clipboardExplain {}", desc: "объяснить текст из буфера обмена" },
  ],
  kinds: ["screenText", "readSelected", "translateSelected", "explainSelected",
    "clipboardShow", "clipboardSummary", "clipboardTranslate", "clipboardExplain"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "screenText": {
        ctx.typing(true);
        let text: string;
        try {
          text = await invoke<string>("ocr_screen");
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", `OCR экрана: ошибка (${e})`, false, "screen:ocr");
          ctx.reply(`Не смог распознать экран: ${e}`, "error");
          return true;
        }
        ctx.typing(false);
        if (!text.trim()) {
          ctx.logChat("artus", "OCR экрана: текст не найден (картинка/видео?)", true, "screen:ocr");
          ctx.reply(L("Текста на экране не нашла — похоже, там картинка или видео.", "No text on the screen — it looks like an image or a video."), "");
          return true;
        }
        ctx.logChat("artus", `OCR экрана: ${text.length} символов`, true, "screen:ocr");
        ctx.addMsg("artus", `${L("Текст с экрана", "Text from the screen")}:\n${text.slice(0, 1500)}${text.length > 1500 ? "…" : ""}`);
        try {
          const answer = await llmText(
            [
              "Ты АРТУС. Пользователь спрашивает, что у него на экране компьютера.",
              "Ниже текст, распознанный с экрана (OCR, возможны ошибки распознавания).",
              "Кратко опиши по-русски (2-4 предложения), что перед пользователем:",
              "какая программа/сайт, что происходит. Если текст пуст или бессмысленный — скажи честно.",
              "",
              "ТЕКСТ С ЭКРАНА:",
              text,
            ].join("\n"),
            "что на экране",
            ctx,
          );
          ctx.reply(answer || L("На экране, судя по тексту, ничего осмысленного.", "Judging by the text, there is nothing meaningful on the screen."), "ok", answer);
        } catch (e) {
          ctx.logChat("artus", `LLM по экрану: ошибка (${e})`, false, "screen:llm");
          // LLM недоступна — честно отдаём сырой OCR-текст
          ctx.reply(`${L("Экран без описания, вот что распознала", "No description — here is what I recognized")}:\n${text.slice(0, 800)}`, "");
        }
        return true;
      }

      case "readSelected": {
        const r = await getSelected(ctx);
        if (!r) return true;
        ctx.reply(r.text, "ok", r.text);
        return true;
      }

      case "translateSelected": {
        const r = await getSelected(ctx);
        if (!r) return true;
        const lang = String(intent.params.lang ?? "").trim();
        ctx.typing(true);
        try {
          const answer = await llmText(
            [
              "Ты переводчик. Твой ответ — ТОЛЬКО перевод, одна строка, без пояснений и без кавычек.",
              lang ? `Целевой язык: ${lang}.` : "Если текст на русском — переведи на английский, иначе на русский.",
              "Возврат исходника вместо перевода — ошибка.",
            ].join(" "),
            // текст в кавычках-ограничителях: модель принимает его за команду себе
            `Текст: «${r.text}»`,
            ctx,
          );
          ctx.typing(false);
          ctx.reply(answer || "Перевод не удался — модель вернула пусто.", "ok", answer);
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", `Перевод выделенного: ошибка (${e})`, false, "screen:llm");
          ctx.reply(`Перевод не удался: ${e}`, "error");
        }
        return true;
      }

      case "explainSelected": {
        const r = await getSelected(ctx);
        if (!r) return true;
        ctx.typing(true);
        try {
          const answer = await llmText(
            [
              "Ты АРТУС. Объясни текст пользователя простыми словами по-русски (3-6 предложений):",
              "что это такое, зачем нужно, на что обратить внимание.",
              "Если текст непонятный или слишком короткий — честно скажи.",
            ].join(" "),
            r.text,
            ctx,
          );
          ctx.typing(false);
          ctx.reply(answer || "Не смог объяснить — модель вернула пусто.", "ok", answer);
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", `Объяснение выделенного: ошибка (${e})`, false, "screen:llm");
          ctx.reply(`Объяснение не удалось: ${e}`, "error");
        }
        return true;
      }

      case "clipboardShow": {
        const text = await invoke<string>("clipboard_read").catch(() => "");
        if (!text.trim()) {
          ctx.logChat("artus", "Буфер: пуст или не текст", true, "clipboard:show");
          ctx.reply("Буфер пуст или там не текст.", "");
          return true;
        }
        ctx.logChat("artus", `Буфер: ${text.length} символов`, true, "clipboard:show");
        ctx.reply(text, "ok", text);
        return true;
      }

      case "clipboardSummary":
      case "clipboardTranslate":
      case "clipboardExplain": {
        const text = await invoke<string>("clipboard_read").catch(() => "");
        if (!text.trim()) {
          ctx.logChat("artus", "Буфер: пуст или не текст", true, "clipboard:show");
          ctx.reply("В буфере нет текста — скопируйте что-нибудь и повторите.", "");
          return true;
        }
        ctx.logChat("artus", `Буфер: ${text.length} символов → ${intent.kind}`, true, "clipboard:show");
        const kind = intent.kind;
        ctx.typing(true);
        try {
          const lang = String(intent.params.lang ?? "").trim();
          const system =
            kind === "clipboardSummary"
              ? "Ты АРТУС. Перескажи кратко (2-4 предложения) текст пользователя по-русски."
              : kind === "clipboardTranslate"
                ? "Ты переводчик. Твой ответ — ТОЛЬКО перевод, одна строка, без пояснений и без кавычек. " +
                  (lang ? `Целевой язык: ${lang}.` : "Если текст на русском — переведи на английский, иначе на русский.") +
                  " Возврат исходника вместо перевода — ошибка."
                : "Ты АРТУС. Объясни текст пользователя простыми словами по-русски (3-6 предложений).";
          // текст в кавычках-ограничителях: иначе модель принимает его за команду себе
          const answer = await llmText(system, `Текст: «${text}»`, ctx);
          ctx.typing(false);
          ctx.reply(answer || "Модель вернула пусто.", "ok", answer);
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", `Буфер: LLM не удалась (${e})`, false, "clipboard:llm");
          ctx.reply(`Не удалось: ${e}`, "error");
        }
        return true;
      }

      default:
        return false;
    }
  },
};

registerSkill(skill);
