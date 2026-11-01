/**
 * Работа с Microsoft Word: «создай документ отчёт», «запиши в ворд …»,
 * «допиши в документ …», «прочитай ворд», «сохрани документ», «сколько слов в документе».
 * Rust (word.rs) управляет Word через COM: открытый документ — пишем в него,
 * файл — открываем и сохраняем.
 *
 * «Документ» матчится только вместе с глаголом работы с текстом — иначе
 * перехватим чужие фразы («открой документ» остаётся за файлами/программами).
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

const WORD_RE = /(ворд|word|документ[а-яё]*|docx?)/i;

/** Имя файла из фразы: «в файле отчёт.docx», «в документе отчёт». */
function findFile(s: string): string | null {
  const m = s.match(/(?:в\s+)?(?:файл\w*|документе)\s+([а-яёa-z0-9 _\-\\/().]+?)(?=\s+(?:напиши|запиши|допиши|текст|$))/i);
  if (!m) return null;
  let name = m[1].trim();
  if (!/\.(docx|doc)$/i.test(name)) name += ".docx";
  return name;
}

/** Сырой PowerShell-стектрейс → одна понятная фраза (как в excel.ts). */
function humanizeWordError(raw: string): string {
  const r = String(raw);
  if (/несуществующий файл|не найден|could not be found/i.test(r)) {
    return "Такого файла не нашла. Укажите имя с расширением («отчёт.docx») — ищу в Документах, на Рабочем столе и в Загрузках.";
  }
  if (/не запущен/i.test(r)) {
    return "Word не запущен. Скажите «создай документ» — я его создам, или откройте файл в Word.";
  }
  const line = r
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s && !/^(At |in |На строке|\+|CategoryInfo|FullyQualifiedError|•|-\s)/i.test(s));
  return `Word: ${(line ?? r).slice(0, 160)}`;
}

const skill: Skill = {
  id: "word",
  name: "Word",
  desc: "«создай документ», «запиши в ворд …», «допиши …», «прочитай документ», «сохрани», «сколько слов»",

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();
    if (!WORD_RE.test(t)) return null;

    // сколько слов/страниц
    if (/(сколько|посчитай|подсчитай).*(слов|страниц|знаков)|статистик\w*.*(документ|ворд)/.test(t)) {
      return { kind: "wordStats", params: { file: findFile(t) ?? "" }, reply: "Считаю" };
    }
    // создать
    let m = t.match(/^созда(?:й|ть)\s+(?:нов(?:ый|ое)\s+)?(?:ворд\s+|word\s+)?(?:документ|файл)\s*(.*)$/);
    if (m) {
      const name = m[1].replace(/^(под|с)\s+названием\s+/i, "").trim();
      return { kind: "wordCreate", params: { name }, reply: "Создаю документ" };
    }
    // прочитать
    if (/^(прочита|покажи|что)\s*(в\s+)?(ворд|word|документ)/.test(t) || /что\s+(написано|в документе)/.test(t)) {
      return { kind: "wordRead", params: { file: findFile(t) ?? "" }, reply: "Читаю документ" };
    }
    // сохранить / сохранить как
    m = t.match(/^сохрани(?:ть)?\s+(?:ворд\s+|word\s+|документ\s+)?(?:как\s+(.+))?$/);
    if (m) {
      const as = m[1]?.trim() ?? "";
      if (as) {
        return { kind: "wordSaveAs", params: { name: as }, reply: "Сохраняю копию" };
      }
      return { kind: "wordSave", params: { file: findFile(t) ?? "" }, reply: "" };
    }
    // записать/дописать
    m = t.match(/^(запиши|допиши|напиши|впиши)\s+(?:в\s+)?(?:ворд|word|документ\w*)\s*(.*)$/);
    if (m) {
      const rest = m[2]?.trim() ?? "";
      // убираем «в файле X» из начала текста
      const text = rest
        .replace(/^(?:в\s+)?(?:файл\w*|документе)\s+[а-яёa-z0-9_\-\\/().]+\s*/i, "")
        .trim();
      if (!text) return null;
      return {
        kind: "wordWrite",
        params: {
          file: findFile(t) ?? "",
          text,
          append: true,
        },
        reply: "",
      };
    }
    return null;
  },

  tools: [
    {
      sig: "wordWrite {file?, text, append?}",
      desc: "написать текст в Word: append=true (по умолчанию) — дописать в конец документа, false — вставить в начало. file — путь (не указан — активный документ открытого Word). Абзацы разделяй переводом строки",
      dangerous: false,
    },
    { sig: "wordRead {file?, chars?}", desc: "прочитать текст документа Word (первые ~2000 знаков)" },
    { sig: "wordCreate {name?}", desc: "создать новый документ Word (.docx в Документах) и открыть его" },
    { sig: "wordSave {file?}", desc: "сохранить документ Word" },
    { sig: "wordSaveAs {name}", desc: "сохранить активный документ Word под новым именем в Документы" },
    { sig: "wordStats {file?}", desc: "статистика документа Word: слова, страницы, знаки" },
  ],
  kinds: ["wordWrite", "wordRead", "wordCreate", "wordSave", "wordSaveAs", "wordStats"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    try {
      switch (intent.kind) {
        case "wordWrite": {
          const text = String(intent.params.text ?? "").trim();
          if (!text) {
            ctx.reply("Не расслышала текст — что записать в документ?", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("word_write", {
            file: String(intent.params.file ?? "") || null,
            text,
            append: intent.params.append !== false,
          });
          ctx.reply(msg, "ok", "Записала в документ");
          return true;
        }
        case "wordRead": {
          ctx.typing(true);
          const msg = await invoke<string>("word_read", {
            file: String(intent.params.file ?? "") || null,
            chars: 2000,
          });
          ctx.addMsg("artus", msg, "ok");
          const spoken = msg.length > 300 ? msg.slice(0, 300) + "…" : msg;
          ctx.reply("", "ok", spoken);
          return true;
        }
        case "wordCreate": {
          ctx.typing(true);
          const msg = await invoke<string>("word_create", {
            name: String(intent.params.name ?? "") || null,
          });
          ctx.reply(msg, "ok", "Документ создала");
          return true;
        }
        case "wordSave": {
          ctx.typing(true);
          const msg = await invoke<string>("word_save", {
            file: String(intent.params.file ?? "") || null,
          });
          ctx.reply(msg, "ok", "Сохранила документ");
          return true;
        }
        case "wordSaveAs": {
          const name = String(intent.params.name ?? "").trim();
          if (!name) {
            ctx.reply("Под каким именем сохранить? Например: «сохрани документ как отчёт».", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("word_save_as", { name });
          ctx.reply(msg, "ok", "Сохранила документ");
          return true;
        }
        case "wordStats": {
          ctx.typing(true);
          const msg = await invoke<string>("word_stats", {
            file: String(intent.params.file ?? "") || null,
          });
          ctx.reply(msg, "ok");
          return true;
        }
        default:
          return false;
      }
    } catch (e) {
      const msg = String(e);
      ctx.reply(
        /0x800401E3|Invalid class string/i.test(msg)
          ? humanizeWordError("Word не запущен")
          : humanizeWordError(msg),
        "error",
      );
      return true;
    } finally {
      ctx.typing(false);
    }
  },
};

registerSkill(skill);
