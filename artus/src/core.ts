/**
 * Машина состояний нейро-ядра АРТУСа.
 * idle (готов) → listening (запись) / thinking (обдумывание)
 * thinking → speaking (ответ) или error
 */

import { getLang } from "./i18n";

export type CoreState = "idle" | "listening" | "thinking" | "speaking" | "searching" | "error";

export const STATE_COLORS: Record<CoreState, string> = {
  idle: "#37c6ff",
  listening: "#ff8a3d",
  thinking: "#ffd23f",
  speaking: "#3ddc97",
  searching: "#c77dff",
  error: "#ff5470",
};

const STATE_LABELS: Record<CoreState, string> = {
  idle: "готов",
  listening: "слушаю",
  thinking: "думаю",
  speaking: "отвечаю",
  searching: "ищу",
  error: "команда не распознана",
};

/** Английские подписи состояния (этап 33: оверлей на uiLang). */
const STATE_LABELS_EN: Record<CoreState, string> = {
  idle: "ready",
  listening: "listening",
  thinking: "thinking",
  speaking: "speaking",
  searching: "searching",
  error: "command not recognized",
};

let state: CoreState = "idle";
let revertTimer: number | null = null;
const listeners = new Set<(s: CoreState, color: string) => void>();

function apply(s: CoreState, autoRevertMs?: number): void {
  state = s;
  if (revertTimer !== null) {
    clearTimeout(revertTimer);
    revertTimer = null;
  }
  if (autoRevertMs) {
    revertTimer = window.setTimeout(() => apply("idle"), autoRevertMs);
  }
  const label = document.getElementById("stateLabel");
  if (label) {
    label.textContent = getLang() === "en" ? STATE_LABELS_EN[s] : STATE_LABELS[s];
    label.dataset.state = s;
  }
  document.documentElement.style.setProperty("--state", STATE_COLORS[s]);
  for (const fn of listeners) fn(s, STATE_COLORS[s]);
}

export function setState(s: CoreState, autoRevertMs?: number): void {
  apply(s, autoRevertMs);
}

export function getState(): CoreState {
  return state;
}

export function onStateChange(fn: (s: CoreState, color: string) => void): void {
  listeners.add(fn);
  fn(state, STATE_COLORS[state]);
}

// ── Отмена цепочки шагов (этап 6) ──
// resolveConfirm(false) ставит флаг; исполнитель цепочки проверяет после шага.
let chainCancelled = false;

export function cancelChain(): void {
  chainCancelled = true;
}

export function resetChainCancel(): void {
  chainCancelled = false;
}

export function chainCancelledNow(): boolean {
  return chainCancelled;
}
