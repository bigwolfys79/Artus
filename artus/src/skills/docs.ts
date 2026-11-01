/**
 * Этап 9: локальная библиотека документов (чат с документами без интернета).
 * txt/md/pdf/csv/json из папки «Библиотека» индексируются в чанки, поиск —
 * BM25-лайт (Rust: docs.rs). Найденные отрывки отдаются в чат.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface DocHit { file: string; chunk: number; score: number; text: string }
interface DocsStatus { files: number; chunks: number; dir: string }

const skill: Skill = {
  id: "docs",
  name: "Библиотека документов",
  desc: "вопросы по вашим txt/pdf из папки «Библиотека» — поиск по содержимому офлайн",

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[?!.]+$/g, "").trim();
    if (/^переиндексируй документы$/.test(t)) {
      return { kind: "reindexDocs", params: {}, reply: "" };
    }
    if (/^(статус библиотеки|что в библиотеке|библиотека)$/.test(t)) {
      return { kind: "docsStatus", params: {}, reply: "" };
    }
    let m = t.match(/^(?:что(?: в документах| в документе[а-яё]*| в библиотеке) сказано про|поищи в документах?|найди в документе\w*|поиск по документам[:.]?)\s+(.+)$/);
    if (m) {
      return { kind: "searchDocs", params: { query: m[1] }, reply: "" };
    }
    m = t.match(/^(?:что в документах|поиск по документам|по документам)\s+(?:про\s+)?(.+)$/);
    if (m) {
      return { kind: "searchDocs", params: { query: m[1] }, reply: "" };
    }
    // английские команды (этап 33)
    if (/^(re-?index|rebuild) (the )?documents?$/.test(t)) {
      return { kind: "reindexDocs", params: {}, reply: "" };
    }
    if (/^(documents?|library) status$|^(what'?s in (the|my) (library|documents))$/.test(t)) {
      return { kind: "docsStatus", params: {}, reply: "" };
    }
    m = t.match(/^(?:what do (my|the) documents say about|search (my|the) documents? (for|about)|find in documents?)\s+(.+)$/);
    if (m) {
      return { kind: "searchDocs", params: { query: m[m.length - 1] }, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "searchDocs {query}", desc: "поиск по личной библиотеке документов пользователя (txt/pdf/docx в папке «Библиотека»); вопрос по содержимому документов — сначала поиск здесь" },
    { sig: "docsStatus {}", desc: "статус библиотеки: сколько файлов и чанков проиндексировано" },
  ],
  kinds: ["searchDocs", "docsStatus", "reindexDocs"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "searchDocs": {
        const query = String(intent.params.query ?? "").trim();
        if (!query) return false;
        ctx.typing(true);
        try {
          const st = await invoke<DocsStatus>("docs_status");
          if (!st.chunks) {
            ctx.reply(
              "Библиотека пуста. Положите txt/pdf/docx в папку «Библиотека» (кнопка в ⚙) и скажите «переиндексируй документы».",
              "",
            );
            return true;
          }
          const hits = await invoke<DocHit[]>("docs_search", { query, top: 3 });
          if (!hits.length) {
            ctx.reply(`По «${query}» в библиотеке ничего не нашёл.`, "");
          } else {
            const body = hits
              .map((h) => `📄 ${h.file}, фрагмент ${h.chunk}:\n${h.text}${h.text.length >= 400 ? "…" : ""}`)
              .join("\n\n———\n\n");
            ctx.addMsg("artus", `Нашёл в документах по «${query}»:\n\n${body}`, "ok");
            ctx.reply("", "ok", `Нашёл в ${hits[0].file} — отрывок в чате`);
          }
        } catch (e) {
          ctx.reply(String(e), "error");
        } finally {
          ctx.typing(false);
        }
        return true;
      }
      case "docsStatus": {
        const st = await invoke<DocsStatus>("docs_status");
        ctx.addMsg("artus", `Библиотека: ${st.files} файлов, ${st.chunks} чанков.\n${st.dir}`, "ok");
        ctx.reply("", "ok", `В библиотеке ${st.files} файлов`);
        return true;
      }
      case "reindexDocs": {
        ctx.typing(true);
        try {
          await invoke("docs_index_clear");
          const res = await invoke<{ files: unknown[]; chunks: number }>("docs_reindex");
          ctx.reply(`Библиотека переиндексирована: ${res.files.length} файлов, ${res.chunks} чанков.`, "ok", "Библиотека готова");
        } catch (e) {
          ctx.reply(String(e), "error");
        } finally {
          ctx.typing(false);
        }
        return true;
      }
      default:
        return false;
    }
  },
};

registerSkill(skill);
