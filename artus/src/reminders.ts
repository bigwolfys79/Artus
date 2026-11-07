import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { speak } from "./tts";
import { L } from "./i18n";

interface Reminder {
  at: number; // epoch ms
  text: string;
  fired: boolean;
}

const KEY = "artus.reminders";

// Код модуля выполняется в ОБОИХ окнах (main.ts — единая точка входа).
// Тикать и озвучивать должен только главный: иначе каждое напоминание
// срабатывало дважды (двойной notify + двойная озвучка). Окно справки тоже
// не владелец — main.ts грузится и в нём.
const IS_OWNER =
  getCurrentWindow().label !== "settings" &&
  getCurrentWindow().label !== "help" &&
  location.hash !== "#settings";

let onFire: ((text: string) => void) | null = null;
let timer: number | null = null;

function load(): Reminder[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as Reminder[];
  } catch {
    return [];
  }
}

function save(list: Reminder[]): void {
  localStorage.setItem(KEY, JSON.stringify(list));
}

/** Регистрировать обработчик имеет смысл только в главном окне. */
export function setReminderHandler(handler: (text: string) => void): void {
  if (!IS_OWNER) return;
  onFire = handler;
}

export function addReminder(atMs: number, text: string): string {
  const list = load();
  list.push({ at: atMs, text, fired: false });
  save(list);
  ensureRunning();
  const when = new Date(atMs).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  return L(`Принято: напомню «${text}» в ${when}`, `Got it: I'll remind you about «${text}» at ${when}`);
}

export function pendingCount(): number {
  return load().filter((r) => !r.fired).length;
}

/** Активные (не сработавшие) напоминания — для сводки (этап 14). */
export function pendingList(): { at: number; text: string }[] {
  return load()
    .filter((r) => !r.fired)
    .map((r) => ({ at: r.at, text: r.text }));
}

function ensureRunning(): void {
  if (!IS_OWNER) return; // окно настроек не тикает — иначе двойные срабатывания
  if (timer === null) timer = window.setInterval(tick, 5000);
}

function tick(): void {
  const now = Date.now();
  const list = load();
  let changed = false;
  for (const r of list) {
    if (!r.fired && r.at <= now) {
      r.fired = true;
      changed = true;
      const msg = L(`Напоминание: ${r.text}`, `Reminder: ${r.text}`);
      // озвучка ОДНА: главный window-хендлер сам делает speak, а второй
      // вызов по токену обрывал первый на полуслове («заикающееся» напоминание)
      if (onFire) onFire(msg);
      else speak(msg, true);
      invoke("notify", { title: L("АРТУС · напоминание", "ARTUS · reminder"), body: r.text }).catch(() => {});
    }
  }
  // чистим отработанное: fired=true копился в localStorage вечно
  const kept = list.filter((r) => !r.fired || now - r.at < 86_400_000);
  if (changed || kept.length !== list.length) save(kept);
  if (kept.every((r) => r.fired)) {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
}

// Запускаем при старте, если есть активные напоминания (переживают перезапуск).
// Только в главном окне — см. IS_OWNER.
if (IS_OWNER && load().some((r) => !r.fired)) ensureRunning();
