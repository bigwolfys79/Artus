/**
 * Этап 27: computer-use V1 — «нажми на "Настройки"».
 * Без vision-модели, честно офлайн: скриншот → WinRT OCR с координатами
 * слов (BoundingRect) → поиск последовательности слов → клик в центр
 * надписи (mouse_click, этап 12). Опасное действие — всегда подтверждение.
 * Координаты скриншота ≈ координатам клика (та же система, что и в этапе 12);
 * на нескольких мониторах виден только основной.
 * Максимальное логирование: computeruse:ocr / computeruse:match /
 * computeruse:click / declined.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface OcrWord { t: string; x: number; y: number; w: number; h: number }

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "computeruse",
  get name() { return L("Клик по надписи (computer-use)", "Click by label (computer-use)"); },
  get desc() {
    return L(
      '«нажми на "Настройки"» — скриншот → OCR → клик в центр надписи (с подтверждением)',
      '«click on "Settings"» — screenshot → OCR → click the label center (with confirmation)',
    );
  },

  match(text: string): Intent | null {
    const t = norm(text).replace(/[!.,]+$/, "");
    // «нажми на X» / «кликни на X» / «нажми "X"»
    let m = t.match(/^(?:нажми|кликни|нажать|кликнуть)(?:\s+на)?\s+(.+)$/);
    if (m && m[1].trim()) {
      const arg = m[1].trim();
      if (/^[a-z0-9+]+$/i.test(arg.replace(/["«»']/g, ""))) return null;
      return { kind: "clickByText", params: { text: arg.replace(/["«»']/g, "").trim() }, reply: "" };
    }
    // английские команды (этап 33): «click on Settings», «press "File"»
    m = t.match(/^(?:click|press)(?: on)? (.+)$/);
    if (m && m[1].trim()) {
      const arg = m[1].trim();
      if (/^[a-z0-9+]+$/i.test(arg.replace(/[""'']/g, ""))) return null; // hotkeys — не надпись
      return { kind: "clickByText", params: { text: arg.replace(/[""'']/g, "").trim() }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "clickByText {text}",
      get desc() {
        return L(
          "кликнуть по надписи на экране: text — что написано на кнопке/ссылке (всегда с подтверждением)",
          "click a label on the screen: text — what is written on the button/link (always with confirmation)",
        );
      },
      dangerous: true,
    },
  ],
  kinds: ["clickByText"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "clickByText") return false;
    const phrase = String(intent.params.text ?? "").trim();
    if (!phrase) return false;
    ctx.typing(true);
    let words: OcrWord[];
    try {
      words = await invoke<OcrWord[]>("ocr_screen_words");
    } catch (e) {
      ctx.typing(false);
      ctx.logChat("artus", L(`Computer-use: OCR не удался (${e})`, `Computer-use: OCR failed (${e})`), false, "computeruse:ocr");
      ctx.reply(L(`Не смог распознать экран: ${e}`, `Could not recognize the screen: ${e}`), "error");
      return true;
    }
    ctx.logChat("artus", L(`Computer-use: OCR — ${words.length} слов`, `Computer-use: OCR — ${words.length} words`), true, "computeruse:ocr");
    if (!words.length) {
      ctx.typing(false);
      ctx.reply(L("Текста на экране не нашла — кликать некуда.", "No text on the screen — nothing to click."), "");
      return true;
    }

    // скользящее окно: последовательность слов на экране, вхождение всех слов фразы по порядку
    const toks = norm(phrase).split(/\s+/).filter(Boolean);
    let best: { i: number; len: number; score: number } | null = null;
    for (let i = 0; i < words.length; i++) {
      let score = 0;
      let j = i;
      for (const tok of toks) {
        let matched = false;
        while (j < words.length) {
          const w = norm(words[j].t);
          if (w === tok || w.startsWith(tok) || tok.startsWith(w)) {
            matched = true;
            score += w === tok ? 2 : 1;
            j += 1;
            break;
          }
          // пропускаем только одно «мусорное» слово между (артефакты OCR)
          if (j + 1 < words.length) {
            const w2 = norm(words[j + 1].t);
            if (w2 === tok || w2.startsWith(tok) || tok.startsWith(w2)) {
              j += 2;
              matched = true;
              score += 1;
              break;
            }
          }
          break;
        }
        if (!matched) break;
      }
      if (score > 0 && (!best || score > best.score)) best = { i, len: j - i, score };
    }
    ctx.typing(false);
    if (!best || best.score < 2) {
      const visible = words.slice(0, 15).map((w) => w.t).join(", ");
      ctx.logChat("artus", L(`Computer-use: надпись «${phrase}» не найдена`, `Computer-use: label «${phrase}» not found`), true, "computeruse:match-fail");
      ctx.reply(L(`Надпись «${phrase}» на экране не нашла. Видны: ${visible}…`, `Label «${phrase}» not found on screen. Visible: ${visible}…`), "");
      return true;
    }
    const seg = words.slice(best.i, best.i + best.len);
    // центр ограничивающего прямоугольника надписи
    const left = Math.min(...seg.map((w) => w.x));
    const right = Math.max(...seg.map((w) => w.x + w.w));
    const top = Math.min(...seg.map((w) => w.y));
    const bottom = Math.max(...seg.map((w) => w.y + w.h));
    const x = Math.round((left + right) / 2);
    const y = Math.round((top + bottom) / 2);
    const label = seg.map((w) => w.t).join(" ");
    ctx.logChat("artus", L(`Computer-use: матч «${phrase}» → «${label}» в (${x}, ${y})`, `Computer-use: match «${phrase}» → «${label}» at (${x}, ${y})`), true, "computeruse:match");
    if (await ctx.askConfirm(L(`Кликнуть по «${label}» в точке (${x}, ${y})?`, `Click «${label}» at (${x}, ${y})?`))) {
      try {
        await invoke("mouse_click", { x, y, button: null });
        ctx.logChat("artus", L(`Computer-use: клик по «${label}» (${x}, ${y}) выполнен`, `Computer-use: click on «${label}» (${x}, ${y}) done`), true, "computeruse:click");
        ctx.reply(L(`Кликнула по «${label}».`, `Clicked «${label}».`), "ok", L("Готово", "Done"));
      } catch (e) {
        ctx.logChat("artus", L(`Computer-use: клик не удался (${e})`, `Computer-use: click failed (${e})`), false, "computeruse:click");
        ctx.reply(`${L("Клик не удался", "Click failed")}: ${e}`, "error");
      }
    } else {
      ctx.logChat("artus", L(`Computer-use: пользователь отменил клик по «${label}»`, `Computer-use: user cancelled the click on «${label}»`), true, "computeruse:click:declined");
    }
    return true;
  },
};

registerSkill(skill);
