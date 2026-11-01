/**
 * Работа с Excel: «запиши в эксель на листе 1 в ячейку B2 формулу равно а1 плюс и3»,
 * «прочитай эксель в ячейке B2», «какие листы в экселе», «сохрани эксель».
 * Rust (excel.rs) управляет Excel через COM: открытая книга — пишем в неё,
 * файл — открываем и сохраняем.
 *
 * Ссылки распознаём и кириллицей: названия букв по таблице английского
 * алфавита («би2»→B2, «ай5»→A5, «эл1»→L1) и одиночные буквы (а1→A1, и3→I3).
 * Функции — только английские (=SUM(...)); русские названия основных
 * («сумм», «если») переводим сами.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

// Соответствия — по таблице «английский алфавит с русским произношением»
// (Википедия: A=эй, B=би, C=си, D=ди, E=и, I=ай, L=эл, M=эм, N=эн…),
// с уточнением пользователя: одиночная «и» = колонка I.
const COL_NAMES: Record<string, string> = {
  "эй": "a", "би": "b", "си": "c", "ди": "d", "джи": "g", "эйч": "h", "аш": "h",
  "ай": "i", "джей": "j", "кей": "k", "эл": "l", "эм": "m", "эн": "n", "оу": "o",
  "пи": "p", "кью": "q", "ар": "r", "эс": "s", "ти": "t", "ю": "u", "ви": "v",
  "дабл ю": "w", "даблъю": "w", "дабл": "w", "экс": "x", "икс": "x", "вай": "y",
  "зи": "z", "зэд": "z",
};
const RU_COL: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "g", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "c", т: "t", у: "u", ф: "f", х: "x", ц: "c", э: "e", ю: "u",
};

// «би2», «ай 5» → ссылка на ячейку (имена букв могут произноситься раздельно)
const COL_NAMES_RE =
  /(эй|би|си|ди|джи|эйч|аш|ай|джей|кей|эл|эм|эн|оу|пи|кью|ар|эс|ти|ви|экс|икс|вай|зи|зэд|дабл(?:\s*ю)?)\s*(\d{1,4})/gi;

function colFromName(word: string): string | null {
  return COL_NAMES[word.toLowerCase()] ?? null;
}

/** Русские названия функций → английские. */
const RU_FUNCS: Record<string, string> = {
  "сумм": "SUM", "срзнач": "AVERAGE", "мин": "MIN", "макс": "MAX",
  "если": "IF", "счёт": "COUNT", "счет": "COUNT", "округл": "ROUND",
  "суммесли": "SUMIF", "впр": "VLOOKUP", "длина": "LEN",
};

/** «формулу равно а1 плюс и3» → "=A1+I3" (ссылки и функции — латиница). */
function normalizeFormula(s: string): string {
  // порядок важен: сначала составные («умножить на»), потом одиночные;
  // \b с кириллицей не работает — границы через lookaround
  const words: Record<string, string> = {
    "больше или равно": ">=", "меньше или равно": "<=", "не равно": "<>",
    "умножить на": "*", "разделить на": "/", "двоеточени": ":",
    "больше": ">", "меньше": "<",
    "плюс": "+", "минус": "-", "умножить": "*", "разделить": "/", "равно": "=",
  };
  let t = s.trim().replace(/^=\s*/, "=").replace(/^равно\s*/i, "=");
  for (const [ru, op] of Object.entries(words)) {
    t = t.replace(new RegExp(`(?<![а-яёa-z])${ru}(?![а-яёa-z])`, "gi"), ` ${op} `);
  }
  // сначала названия букв: «би2», «ай5», остальное — по одиночным буквам
  t = t.replace(COL_NAMES_RE, (_m, name: string, digits: string) => {
    const col = colFromName(name);
    return col ? ` ${col}${digits} ` : _m;
  });
  return t.replace(/[а-яё]+/gi, (word) => {
    const low = word.toLowerCase();
    if (RU_FUNCS[low]) return RU_FUNCS[low];
    // одиночная буква (+цифры) → колонка
    const ref = low.match(/^([а-яё])(\d*)$/);
    if (ref && RU_COL[ref[1]]) return RU_COL[ref[1]] + ref[2];
    return word;
  }).replace(/\s+/g, "");
}

/** Первая ссылка на ячейку в тексте: «в ячейке B2», «в и3», «би 2», «ай5». */
function findCell(s: string): string | null {
  const named = [...s.matchAll(COL_NAMES_RE)][0];
  if (named) {
    const col = colFromName(named[1]);
    if (col) return (col + named[2]).toUpperCase();
  }
  const m = s.match(/(?:ячейк[а-яё]*\s+)?(?<![a-zа-яё\d])([a-zа-яё]{1,2}\d{1,4})(?![a-zа-яё\d])/i);
  if (!m) return null;
  const low = m[1].toLowerCase();
  if (/^[a-z]{1,2}\d{1,4}$/.test(low)) return low.toUpperCase();
  const mm = low.match(/^([а-яё])(\d{1,4})$/);
  return mm && RU_COL[mm[1]] ? (RU_COL[mm[1]] + mm[2]).toUpperCase() : null;
}

/** Лист: «на листе 2», «лист отчёт», по умолчанию Лист1. */
function findSheet(s: string): string {
  const m = s.match(/(?:на\s+)?лист[а-яё]*\s+([0-9]+|[а-яёa-z0-9_]+)/i);
  if (!m) return "Лист1";
  return /^\d+$/.test(m[1]) ? `Лист${m[1]}` : m[1];
}

/** Файл: «в файле отчёт.xlsx», «в книге отчет», иначе активная книга. */
function findFile(s: string): string | null {
  const m = s.match(/(?:в\s+)?(?:файл[а-яё]*|книг[а-яё]*)\s+([а-яёa-z0-9 _\-\\/().]+?)(?=\s+(?:на\s+лист|в\s+ячейк|в\s+[a-zа-яё]{1,2}\d|формул|значен|$))/i);
  if (!m) return null;
  let name = m[1].trim();
  if (!/\.(xlsx|xls|xlsm)$/i.test(name)) name += ".xlsx";
  return name;
}

const EXCEL_RE = /(excel|эксел|эксель|книг|таблиц[аеу]|лист|csv)/i;

/** «A1:C5», «с B2 по D4», одна ячейка → строка диапазона или null. */
function findRange(s: string): string | null {
  const m = s.match(/([a-zа-яё]{1,2}\d{1,4})\s*(?::-|по|до)\s*([a-zа-яё]{1,2}\d{1,4})/i);
  if (m) {
    const a = findCell(m[1]);
    const b = findCell(m[2]);
    if (a && b) return `${a}:${b}`;
  }
  const single = findCell(s);
  return single ? `${single}:${single}` : null;
}

/** Ячейки строки: «5, 10, 15» → ["5","10","15"] (по запятым/слову «и»). */
function rowValues(s: string): string[] {
  return s
    .split(/,|\s+и\s+/i)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Сырой PowerShell-стектрейс → одна понятная фраза для чата. */
function humanizeExcelError(raw: string): string {
  const r = String(raw);
  if (/совпадает с именем другой|уже открыт в другом экземпляре/i.test(r)) {
    return "Файл уже открыт в другом экземпляре Excel (возможно, остался скрытый процесс от прошлой команды). Закройте Excel полностью (Ctrl+Shift+Esc → Excel → Снять задачу, если окон не видно) и повторите.";
  }
  if (/несуществующий файл|не удалось (открыть|найти)|could not be found/i.test(r)) {
    return "Такого файла не нашла. Укажите имя с расширением («отчёт.xlsx») — ищу на Рабочем столе и в Документах.";
  }
  if (/не запущен/i.test(r)) {
    return "Excel не запущен. Откройте книгу в Excel — и я буду писать прямо в неё.";
  }
  // первая содержательная строка исключения, без At line:/CategoryInfo/стека
  const line = r
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s && !/^(At |in |На строке|\+|CategoryInfo|FullyQualifiedError|но одной|может быть вызвана|•|-\s)/i.test(s));
  return `Excel: ${(line ?? r).slice(0, 160)}`;
}

const skill: Skill = {
  id: "excel",
  name: "Excel",
  desc: "«запиши в эксель … формулу равно а1+и3» / «прочитай ячейку» / «сохрани»",

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();
    if (!EXCEL_RE.test(t) && !/прочитай ячейк|что в ячейк|диапазон/.test(t)) return null;

    // создать книгу: «создай эксель отчёт», «создай книгу …»
    let m = t.match(/^созда(?:й|ть)\s+(?:нов(?:ую|ый)\s+)?(excel|эксел[а-яё]*|книг[а-яё]*|таблицу)\s*(.*)$/);
    if (m) {
      return { kind: "excelCreate", params: { name: m[2]?.trim() ?? "" }, reply: "Создаю книгу Excel" };
    }
    // выгрузка в CSV: «сохрани лист в csv», «экспортируй таблицу в csv»
    m = t.match(/(?:сохрани|экспортируй|выгрузи)\s+(?:лист\s+|таблицу\s+|книгу\s+)?(?:в\s+)?csv\s*(.*)$/i);
    if (m) {
      return {
        kind: "excelExportCsv",
        params: { file: findFile(t) ?? "", sheet: findSheet(t), name: m[1]?.trim() ?? "" },
        reply: "Выгружаю в CSV",
      };
    }
    // добавить/переименовать лист
    m = t.match(/^(?:до)?бавь\s+лист\s+(.+)$/i);
    if (m) {
      return { kind: "excelAddSheet", params: { file: findFile(t) ?? "", name: m[1].trim() }, reply: "Добавляю лист" };
    }
    m = t.match(/^переименуй\s+лист\s+(.+?)\s+(?:в|на)\s+(.+)$/i);
    if (m) {
      return { kind: "excelRenameSheet", params: { file: findFile(t) ?? "", old: m[1].trim(), new: m[2].trim() }, reply: "Переименовываю лист" };
    }
    // дозапись строки: «дозапиши строку 5, 10, 15», «добавь строку …»
    m = t.match(/^(?:до)?запиши\s+строку\s+(.+)$/i) || t.match(/^(?:доба)?вь\s+строку\s+(.+)$/i);
    if (m && (EXCEL_RE.test(t) || /лист/.test(t))) {
      const vals = rowValues(m[1]);
      if (vals.length) {
        return {
          kind: "excelAppendRow",
          params: { file: findFile(t) ?? "", sheet: findSheet(t), values: vals.join("\t") },
          reply: "Дописываю строку",
        };
      }
    }
    // диапазоны: прочитать
    m = t.match(/(?:прочита|покажи|что)\s*(?:в\s+)?(?:диапазоне|диапазон|таблицу)\s*(.+)$/i);
    if (m && (EXCEL_RE.test(t) || /диапазон/.test(t))) {
      const range = findRange(m[1]);
      if (range) {
        return {
          kind: "excelReadRange",
          params: { file: findFile(t) ?? "", sheet: findSheet(t), range },
          reply: "Читаю диапазон",
        };
      }
    }
    // диапазоны: записать («запиши в диапазон B2 …») — до общего «запиши»
    m = t.match(/(?:запиши|впиши)\s+в\s+диапазон\s+(\S+)\s+(.+)$/i);
    if (m) {
      const range = findRange(m[1]) ?? m[1].toUpperCase();
      return {
        kind: "excelWriteRange",
        params: { file: findFile(t) ?? "", sheet: findSheet(t), range, values: m[2].trim() },
        reply: "Записываю диапазон",
      };
    }

    // список листов
    if (/какие листы|список листов|какие книги открыты/.test(t)) {
      return { kind: "excelSheets", params: { file: findFile(t) ?? "" }, reply: "Смотрю листы" };
    }
    // сохранить
    if (/сохрани(ть)? (excel|эксел|книгу|файл)/.test(t)) {
      return { kind: "excelSave", params: { file: findFile(t) ?? "" }, reply: "" };
    }
    // записать
    m = t.match(/(?:запиши|впиши|напиши|поставь)\s+(?:в\s+)?(?:excel|эксел\w*)?\s*(.+)/i);
    if (m && (EXCEL_RE.test(t) || /лист|ячейк/.test(t))) {
      const rest = m[1];
      const cell = findCell(rest) ?? "";
      const sheet = findSheet(t);
      const file = findFile(t);
      const fm = rest.match(/формул[а-яё]*\s+(?:равно\s*)?(.+)$/i);
      if (fm && cell) {
        return {
          kind: "excelWrite",
          params: { file: file ?? "", sheet, cell, formula: normalizeFormula(fm[1]) },
          reply: "",
        };
      }
      const vm = rest.match(/(?:значение\s+)?(.+)$/i);
      if (vm && cell) {
        // всё после ссылки на ячейку — значение (текст/число)
        let val = vm[1].trim();
        val = val.replace(/^(?:в\s+)?(?:ячейк\w*\s+)?[a-zа-яё]{1,2}\d{1,4}\s*/i, "").trim();
        val = val.replace(/^(?:на|в)\s+лист[а-яё]*\s+\S+\s*/i, "").trim();
        val = val.replace(/^значение\s+/i, "").trim();
        if (!val) return null;
        return {
          kind: "excelWrite",
          params: { file: file ?? "", sheet, cell, value: val },
          reply: "",
        };
      }
    }
    // прочитать
    m = t.match(/(?:прочита|что\s+(?:в|на)|покажи)\s*(?:в\s+)?(?:excel|эксел[а-яё]*)?\s*(?:в\s+)?(?:ячейк[а-яё]*\s+)?([a-zа-яё]{1,2}\d{1,4})/i);
    if (m && (EXCEL_RE.test(t) || /прочитай|что в ячейк/.test(t))) {
      const cellRaw = m[1].toLowerCase();
      const cell = /^[a-z]{1,2}\d{1,4}$/.test(cellRaw)
        ? cellRaw.toUpperCase()
        : (RU_COL[cellRaw[0]] ?? "") + cellRaw.slice(1);
      if (cell) {
        return {
          kind: "excelRead",
          params: { file: findFile(t) ?? "", sheet: findSheet(t), cell },
          reply: "",
        };
      }
    }
    return null;
  },

  tools: [
    {
      sig: "excelWrite {file?, sheet, cell, value?, formula?}",
      desc: "записать в Excel: sheet — имя листа («Лист1»), cell — адрес («B2»), formula — формула В АНГЛИЙСКОЙ НОТАЦИИ (=A1+B3, =SUM(A1:A5)), или value — текст/число. file — путь к книге (не указан — активная книга открытого Excel). Кириллицу в ссылках переводи сам (а1→A1)",
    },
    { sig: "excelRead {file?, sheet, cell}", desc: "прочитать ячейку Excel" },
    {
      sig: "excelReadRange {file?, sheet, range}",
      desc: "прочитать диапазон Excel (range — «A1:C5»); вернёт таблицу: строки через перевод строки, колонки через табуляцию. «покажи таблицу», «что в диапазоне»",
    },
    {
      sig: "excelWriteRange {file?, sheet, range, values}",
      desc: "записать таблицу в диапазон от левого верхнего угла range; values — строки через \\n, колонки через табуляцию (или запятую в голосовых фразах — используй \\t)",
    },
    { sig: "excelCreate {name?}", desc: "создать новую книгу Excel (.xlsx на Рабочем столе) и открыть её" },
    { sig: "excelAddSheet {file?, name}", desc: "добавить лист в книгу Excel" },
    { sig: "excelRenameSheet {file?, old, new}", desc: "переименовать лист Excel" },
    {
      sig: "excelAppendRow {file?, sheet, values[]}",
      desc: "дописать строку в конец данных на листе (values — массив ячеек по порядку, считай колонки по заголовкам из excelReadRange)",
    },
    { sig: "excelExportCsv {file?, sheet, name?}", desc: "выгрузить лист в CSV-файл на Рабочий стол (UTF-8, разделитель «;»)" },
    { sig: "excelSheets {file?}", desc: "список листов книги Excel" },
    { sig: "excelSave {file?}", desc: "сохранить книгу Excel", dangerous: false },
  ],
  kinds: [
    "excelWrite", "excelRead", "excelSheets", "excelSave",
    "excelReadRange", "excelWriteRange", "excelCreate",
    "excelAddSheet", "excelRenameSheet", "excelAppendRow", "excelExportCsv",
  ],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    try {
      switch (intent.kind) {
        case "excelWrite": {
          const p = intent.params;
          const file = String(p.file ?? "") || null;
          const sheet = String(p.sheet ?? "Лист1");
          const cell = String(p.cell ?? "");
          const formula = String(p.formula ?? "") || null;
          const value = String(p.value ?? "") || null;
          if (!cell) {
            ctx.reply("Не разобрал адрес ячейки — скажите, например, «в ячейку B2».", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("excel_write", { file, sheet, cell, value, formula });
          ctx.reply(msg, "ok", "Записала в Excel");
          return true;
        }
        case "excelRead": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_read", {
            file: String(intent.params.file ?? "") || null,
            sheet: String(intent.params.sheet ?? "Лист1"),
            cell: String(intent.params.cell ?? ""),
          });
          ctx.reply(`${intent.params.cell}: ${msg}`, "ok");
          return true;
        }
        case "excelSheets": {
          ctx.typing(true);
          const sheets = await invoke<string[]>("excel_sheets", {
            file: String(intent.params.file ?? "") || null,
          });
          ctx.addMsg("artus", `Листы:\n${sheets.map((s, i) => `${i + 1}. ${s}`).join("\n")}`, "ok");
          ctx.reply("", "ok", `Листов: ${sheets.length}`);
          return true;
        }
        case "excelSave": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_save", {
            file: String(intent.params.file ?? "") || null,
          });
          ctx.reply(msg, "ok", "Сохранила книгу");
          return true;
        }
        case "excelReadRange": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_read_range", {
            file: String(intent.params.file ?? "") || null,
            sheet: String(intent.params.sheet ?? "Лист1"),
            range: String(intent.params.range ?? ""),
          });
          ctx.addMsg("artus", `${intent.params.range}:\n${msg}`, "ok");
          ctx.reply("", "ok", "Диапазон в чате");
          return true;
        }
        case "excelWriteRange": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_write_range", {
            file: String(intent.params.file ?? "") || null,
            sheet: String(intent.params.sheet ?? "Лист1"),
            range: String(intent.params.range ?? ""),
            values: String(intent.params.values ?? ""),
          });
          ctx.reply(msg, "ok", "Записала диапазон");
          return true;
        }
        case "excelCreate": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_create", {
            name: String(intent.params.name ?? "") || null,
          });
          ctx.reply(msg, "ok", "Книгу создала");
          return true;
        }
        case "excelAddSheet": {
          const name = String(intent.params.name ?? "").trim();
          if (!name) {
            ctx.reply("Как назвать новый лист?", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("excel_add_sheet", {
            file: String(intent.params.file ?? "") || null,
            name,
          });
          ctx.reply(msg, "ok", "Лист добавила");
          return true;
        }
        case "excelRenameSheet": {
          const oldN = String(intent.params.old ?? "").trim();
          const newN = String(intent.params.new ?? "").trim();
          if (!oldN || !newN) {
            ctx.reply("Скажите так: «переименуй лист Лист1 в Отчёт».", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("excel_rename_sheet", {
            file: String(intent.params.file ?? "") || null,
            old: oldN,
            new: newN,
          });
          ctx.reply(msg, "ok", "Лист переименовала");
          return true;
        }
        case "excelAppendRow": {
          const raw = intent.params.values;
          const values = Array.isArray(raw)
            ? raw.map((v) => String(v))
            : String(raw ?? "")
                .split(/[,;\t]|\s+и\s+/i)
                .map((v) => v.trim())
                .filter(Boolean);
          if (!values.length) {
            ctx.reply("Не расслышала значения строки — что дописать?", "error");
            return true;
          }
          ctx.typing(true);
          const msg = await invoke<string>("excel_append_row", {
            file: String(intent.params.file ?? "") || null,
            sheet: String(intent.params.sheet ?? "Лист1"),
            values,
          });
          ctx.reply(msg, "ok", "Строку дописала");
          return true;
        }
        case "excelExportCsv": {
          ctx.typing(true);
          const msg = await invoke<string>("excel_export_csv", {
            file: String(intent.params.file ?? "") || null,
            sheet: String(intent.params.sheet ?? "Лист1"),
            name: String(intent.params.name ?? "") || null,
          });
          ctx.reply(msg, "ok", "CSV на Рабочем столе");
          return true;
        }
        default:
          return false;
      }
    } catch (e) {
      const msg = String(e);
      ctx.reply(
        /0x800401E3|Invalid class string/i.test(msg)
          ? humanizeExcelError("Excel не запущен")
          : humanizeExcelError(msg),
        "error",
      );
      return true;
    } finally {
      ctx.typing(false);
    }
  },
};

registerSkill(skill);
