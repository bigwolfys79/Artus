/**
 * Этап 12: управление окнами и мышью.
 * «сверни всё», «закрой окно», «переключи окно» — клавиатурные комбинации
 * через enigo (Rust: inputctl.rs). Клики по координатам — только после
 * подтверждения: вслепую двигать курсор нельзя.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

const ACTIONS: Record<string, string> = {
  "сверни всё": "minimizeAll",
  "сверни все окна": "minimizeAll",
  "покажи рабочий стол": "minimizeAll",
  "сверни окно": "minimize",
  "сверни": "minimize",
  "разверни окно": "maximize",
  // «разверни на весь экран» убрано: без слова «окно» это просьба про видео —
  // обрабатывает модуль браузера (раньше здесь Win+↑ давал снап-разделение экрана)
  "переключи окно": "next",
  "следующее окно": "next",
};

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "winmouse",
  get name() { return L("Окна и мышь", "Windows and mouse"); },
  get desc() {
    return L(
      "«сверни всё», «закрой окно», клики и прокрутка по координатам",
      "«minimize everything», «close the window», clicks and scrolling by coordinates",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.,]+$/g, "").trim();
    for (const [phrase, action] of Object.entries(ACTIONS)) {
      if (t === phrase) {
        return { kind: "winAction", params: { action }, reply: "" };
      }
    }
    if (/^закрой (окно|это окно|активное окно)$/.test(t)) {
      return {
        kind: "winAction", params: { action: "close" },
        confirm: L("Закрыть активное окно (Alt+F4)?", "Close the active window (Alt+F4)?"),
        reply: "",
      };
    }
    let m = t.match(/^кликни (?:в |по )?(\d+)[,\sхx]+(\d+)$/);
    if (m) {
      return {
        kind: "mouseClick", params: { x: parseInt(m[1], 10), y: parseInt(m[2], 10) },
        confirm: L(`Кликнуть мышью в точку (${m[1]}, ${m[2]})?`, `Click the mouse at point (${m[1]}, ${m[2]})?`),
        reply: "",
      };
    }
    m = t.match(/^прокрути (вверх|вниз)(?: на (\d+))?$/);
    if (m) {
      const amount = parseInt(m[2] ?? "3", 10) * (m[1] === "вниз" ? -1 : 1);
      return { kind: "mouseScroll", params: { amount }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "winAction {action}",
      get desc() {
        return L(
          "управление окнами: action = minimize (свернуть активное) | maximize | close | minimizeAll (свернуть всё) | next (переключить на следующее окно)",
          "window control: action = minimize (minimize the active one) | maximize | close | minimizeAll (minimize everything) | next (switch to the next window)",
        );
      },
    },
    {
      sig: "mouseClick {x, y}",
      get desc() { return L("клик мышью по координатам экрана (только после свежего скриншота!)", "mouse click at screen coordinates (only after a fresh screenshot!)"); },
      dangerous: true,
    },
    {
      sig: "mouseScroll {amount}",
      get desc() { return L("прокрутка активного окна; amount > 0 — вверх, < 0 — вниз", "scroll the active window; amount > 0 — up, < 0 — down"); },
    },
  ],
  kinds: ["winAction", "mouseClick", "mouseScroll"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "winAction": {
        try {
          await invoke("window_action", { action: String(intent.params.action) });
          const names: Record<string, string> = {
            minimizeAll: L("Свернул все окна", "Minimized all windows"),
            minimize: L("Свернул окно", "Minimized the window"),
            maximize: L("Развернул окно", "Maximized the window"),
            close: L("Закрыл окно", "Closed the window"),
            next: L("Переключил окно", "Switched the window"),
          };
          ctx.reply(names[String(intent.params.action)] ?? L("Готово", "Done"), "ok");
        } catch (e) {
          ctx.reply(String(e), "error");
        }
        return true;
      }
      case "mouseClick": {
        if (await ctx.askConfirm(String(intent.confirm ?? L("Кликнуть мышью по экрану?", "Click the mouse on the screen?")))) {
          try {
            await invoke("mouse_click", { x: Number(intent.params.x), y: Number(intent.params.y), button: null });
            ctx.reply(L("Кликнул.", "Clicked."), "ok");
          } catch (e) {
            ctx.reply(String(e), "error");
          }
        }
        return true;
      }
      case "mouseScroll": {
        try {
          await invoke("mouse_scroll", { amount: Number(intent.params.amount) });
          ctx.reply(L("Прокрутил.", "Scrolled."), "ok");
        } catch (e) {
          ctx.reply(String(e), "error");
        }
        return true;
      }
      default:
        return false;
    }
  },
};

registerSkill(skill);
