/**
 * i18n-приёмка (правило двуязычности из AGENTS.md): каждая статическая метка
 * index.html (label, h1–h3, button, p.hint, option) обязана иметь en-перевод
 * в STATIC_EN — те же селекторы и нормализацию, что в applyStaticI18n().
 * Новая метка без перевода = падающий тест.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { STATIC_EN } from "./i18n";

describe("i18n — статические метки index.html переведены", () => {
  it("у каждой cyrillic-метки есть ключ в STATIC_EN", () => {
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const doc = new JSDOM(html).window.document;
    const lower = new Set(Object.keys(STATIC_EN).map((k) => k.toLowerCase()));
    const missing: string[] = [];

    // та же рекурсия по текстовым узлам, что в applyStaticI18n
    const collect = (el: Element): void => {
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3) {
          // TEXT_NODE
          const key = (node.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
          if (key && /[а-яё]/.test(key) && !lower.has(key)) missing.push(key);
        } else if (node.nodeType === 1) {
          collect(node as Element);
        }
      }
    };
    doc.querySelectorAll("label, h1, h2, h3, summary, button, p.hint, option").forEach(collect);

    // Легитимные исключения (по дизайну, а не пропуск):
    //  • «артус» — имя бренда (h1), не переводится;
    //  • «да»/«отмена» — кнопки #confirmYes/#confirmNo, переводятся отдельным
    //    OVERLAY_EN-блоком applyStaticI18n по id, а не через STATIC_EN;
    //  • «русский» — названия языков в селектах выбора языка (нативные имена).
    const ALLOW = new Set(["артус", "да", "отмена", "русский"]);
    expect(missing.filter((k) => !ALLOW.has(k))).toEqual([]);
  });
});
