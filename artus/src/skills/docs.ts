/**
 * Этап 9: локальная библиотека документов (чат с документами без интернета).
 * txt/md/pdf/csv/json из папки «Библиотека» индексируются в чанки, поиск —
 * BM25-лайт (Rust: docs.rs). Найденные отрывки отдаются в чат.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface DocHit { file: string; chunk: number; score: number; text: string }
interface DocsStatus { files: number; chunks: number; dir: string }

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "docs",
  get name() { return L("Библиотека документов", "Document library"); },
  get desc() {
    return L(
      "вопросы по вашим txt/pdf из папки «Библиотека» — поиск по содержимому офлайн",
      "questions about your txt/pdf files from the «Library» folder — offline content search",
    );
  },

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
    {
      sig: "searchDocs {query}",
      get desc() {
        return L(
          "поиск по личной библиотеке документов пользователя (txt/pdf/docx в папке «Библиотека»); вопрос по содержимому документов — сначала поиск здесь",
          "search the user's personal document library (txt/pdf/docx in the «Library» folder); a question about document contents — search here first",
        );
      },
    },
    {
      sig: "docsStatus {}",
      get desc() {
        return L(
          "статус библиотеки: сколько файлов и чанков проиндексировано",
          "library status: how many files and chunks are indexed",
        );
      },
    },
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
              L(
                "Библиотека пуста. Положите txt/pdf/docx в папку «Библиотека» (кнопка в ⚙) и скажите «переиндексируй документы».",
                "The library is empty. Put txt/pdf/docx files into the «Library» folder (button in ⚙) and say «reindex documents».",
              ),
              "",
            );
            return true;
          }
          const hits = await invoke<DocHit[]>("docs_search", { query, top: 3 });
          if (!hits.length) {
            ctx.reply(L(`По «${query}» в библиотеке ничего не нашёл.`, `Nothing found in the library for «${query}».`), "");
          } else {
            const body = hits
              .map((h) => L(`📄 ${h.file}, фрагмент ${h.chunk}:`, `📄 ${h.file}, fragment ${h.chunk}:`) + `\n${h.text}${h.text.length >= 400 ? "…" : ""}`)
              .join("\n\n———\n\n");
            ctx.addMsg("artus", L(`Нашёл в документах по «${query}»:\n\n${body}`, `Found in documents for «${query}»:\n\n${body}`), "ok");
            ctx.reply("", "ok", L(`Нашёл в ${hits[0].file} — отрывок в чате`, `Found in ${hits[0].file} — excerpt in the chat`));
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
        ctx.addMsg("artus", L(`Библиотека: ${st.files} файлов, ${st.chunks} чанков.\n${st.dir}`, `Library: ${st.files} files, ${st.chunks} chunks.\n${st.dir}`), "ok");
        ctx.reply("", "ok", L(`В библиотеке ${st.files} файлов`, `${st.files} files in the library`));
        return true;
      }
      case "reindexDocs": {
        ctx.typing(true);
        try {
          await invoke("docs_index_clear");
          const res = await invoke<{ files: unknown[]; chunks: number }>("docs_reindex");
          ctx.reply(
            L(
              `Библиотека переиндексирована: ${res.files.length} файлов, ${res.chunks} чанков.`,
              `Library reindexed: ${res.files.length} files, ${res.chunks} chunks.`,
            ),
            "ok",
            L("Библиотека готова", "Library is ready"),
          );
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
