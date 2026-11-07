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
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

const WORD_RE = /(ворд|word|документ[а-яё]*|docx?)/i;

/** Имя файла из фразы: «в файле отчёт.docx», «в документе отчёт».
 *  Разделитель ПОГЛОЩАЕТСЯ, а не lookahead: прежний `(?=\s+(?:…|$))` был
 *  недостижим для имени в конце фразы (\s+$ требует хвостовой пробел) —
 *  «сохрани документ отчёт» терял имя и писал в активную книгу. */
function findFile(s: string): string | null {
  const m = s.match(/(?:в\s+)?(?:файл\w*|документе)\s+([а-яёa-z0-9 _\-\\/().]+?)(?:\s+(?:напиши|запиши|допиши|текст)|\s*$)/i);
  if (!m) return null;
  // хвост «что взяли кофе» — продолжение текста, а не часть имени
  let name = m[1].replace(/\s+что\s+.+$/i, "").trim();
  if (!/\.(docx|doc)$/i.test(name)) name += ".docx";
  return name;
}

/** Сырой PowerShell-стектрейс → одна понятная фраза (как в excel.ts). */
function humanizeWordError(raw: string): string {
  const r = String(raw);
  if (/несуществующий файл|не найден|could not be found/i.test(r)) {
    return L(
      "Такого файла не нашла. Укажите имя с расширением («отчёт.docx») — ищу в Документах, на Рабочем столе и в Загрузках.",
      "I couldn't find that file. Give the name with the extension («report.docx») — I look in Documents, on the Desktop and in Downloads.",
    );
  }
  if (/не запущен/i.test(r)) {
    return L(
      "Word не запущен. Скажите «создай документ» — я его создам, или откройте файл в Word.",
      "Word is not running. Say «create a document» — I will create it, or open the file in Word.",
    );
  }
  const line = r
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s && !/^(At |in |На строке|\+|CategoryInfo|FullyQualifiedError|•|-\s)/i.test(s));
  return L(`Word: ${(line ?? r).slice(0, 160)}`, `Word: ${(line ?? r).slice(0, 160)}`);
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "word",
  get name() { return L("Word", "Word"); },
  get desc() {
    return L(
      "«создай документ», «запиши в ворд …», «допиши …», «прочитай документ», «сохрани», «сколько слов»",
      "«create a document», «write to word …», «add …», «read the document», «save», «how many words»",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();
    if (!WORD_RE.test(t)) return null;

    // сколько слов/страниц
    if (/(сколько|посчитай|подсчитай).*(слов|страниц|знаков)|статистик\w*.*(документ|ворд)/.test(t)) {
      return { kind: "wordStats", params: { file: findFile(t) ?? "" }, reply: L("Считаю", "Counting") };
    }
    // создать
    let m = t.match(/^созда(?:й|ть)\s+(?:нов(?:ый|ое)\s+)?(?:ворд\s+|word\s+)?(?:документ|файл)\s*(.*)$/);
    if (m) {
      const name = m[1].replace(/^(под|с)\s+названием\s+/i, "").trim();
      return { kind: "wordCreate", params: { name }, reply: L("Создаю документ", "Creating the document") };
    }
    // прочитать
    if (/^(прочита|покажи|что)\s*(в\s+)?(ворд|word|документ)/.test(t) || /что\s+(написано|в документе)/.test(t)) {
      return { kind: "wordRead", params: { file: findFile(t) ?? "" }, reply: L("Читаю документ", "Reading the document") };
    }
    // сохранить / сохранить как
    m = t.match(/^сохрани(?:ть)?\s+(?:ворд\s+|word\s+|документ\s+)?(?:как\s+(.+))?$/);
    if (m) {
      const as = m[1]?.trim() ?? "";
      if (as) {
        return { kind: "wordSaveAs", params: { name: as }, reply: L("Сохраняю копию", "Saving a copy") };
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
      get desc() {
        return L(
          "написать текст в Word: append=true (по умолчанию) — дописать в конец документа, false — вставить в начало. file — путь (не указан — активный документ открытого Word). Абзацы разделяй переводом строки",
          "write text into Word: append=true (default) — append at the end of the document, false — insert at the beginning. file — path (omitted — the active document of open Word). Separate paragraphs with newlines",
        );
      },
      dangerous: false,
    },
    {
      sig: "wordRead {file?, chars?}",
      get desc() { return L("прочитать текст документа Word (первые ~2000 знаков)", "read the Word document text (first ~2000 characters)"); },
    },
    {
      sig: "wordCreate {name?}",
      get desc() { return L("создать новый документ Word (.docx в Документах) и открыть его", "create a new Word document (.docx in Documents) and open it"); },
    },
    {
      sig: "wordSave {file?}",
      get desc() { return L("сохранить документ Word", "save the Word document"); },
    },
    {
      sig: "wordSaveAs {name}",
      get desc() { return L("сохранить активный документ Word под новым именем в Документы", "save the active Word document under a new name into Documents"); },
    },
    {
      sig: "wordStats {file?}",
      get desc() { return L("статистика документа Word: слова, страницы, знаки", "Word document statistics: words, pages, characters"); },
    },
  ],
  kinds: ["wordWrite", "wordRead", "wordCreate", "wordSave", "wordSaveAs", "wordStats"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    try {
      switch (intent.kind) {
        case "wordWrite": {
          const text = String(intent.params.text ?? "").trim();
          if (!text) {
            ctx.reply(L("Не расслышала текст — что записать в документ?", "I didn't catch the text — what should I write into the document?"), "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("word_write", {
            file: String(intent.params.file ?? "") || null,
            text,
            append: intent.params.append !== false,
          });
          ctx.reply(msg, "ok", L("Записала в документ", "Written to the document"));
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
          ctx.reply(msg, "ok", L("Документ создала", "Document created"));
          return true;
        }
        case "wordSave": {
          ctx.typing(true);
          const msg = await invoke<string>("word_save", {
            file: String(intent.params.file ?? "") || null,
          });
          ctx.reply(msg, "ok", L("Сохранила документ", "Document saved"));
          return true;
        }
        case "wordSaveAs": {
          const name = String(intent.params.name ?? "").trim();
          if (!name) {
            ctx.reply(L("Под каким именем сохранить? Например: «сохрани документ как отчёт».", "What name should I save it under? For example: «save the document as report»."), "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("word_save_as", { name });
          ctx.reply(msg, "ok", L("Сохранила документ", "Document saved"));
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
