/**
 * Архитектура добавляемых модулей (skills).
 * Каждый модуль — самостоятельная функция со своими:
 *   • match()  — быстрыми распознавателями фраз (до регулярок brain.ts);
 *   • tools    — инструментами каталога для LLM (умный режим);
 *   • exec()   — исполнителями новых видов команд.
 * Реестр (registry.ts) собирает всё вместе; ядро АРТУСА не знает о модулях.
 */

import type { Intent } from "../brain";
import type { Settings } from "../settings";

/** Контекст, который ядро даёт модулю для работы с интерфейсом и исполнением. */
export interface SkillContext {
  /** Ответ в чат + озвучка (как reply в main.ts). */
  reply(text: string, cls?: string, spoken?: string): void;
  /** Сообщение в чат без озвучки. */
  addMsg(role: "user" | "artus", text: string, cls?: string): HTMLElement;
  /** Индикатор «думаю». */
  typing(on: boolean): void;
  /** Подтверждение опасного действия; Promise — для цепочек шагов. */
  askConfirm(label: string): Promise<boolean>;
  /** Исполнить готовое намерение (полный конвейер ядра, включая подтверждения). */
  runIntent(intent: Intent): Promise<void>;
  /** Запись в журнал. */
  logChat(kind: "user" | "artus", text: string, ok: boolean, detail?: string): void;
  /** Окно выбора с нумерованным списком + выбор голосом; intents[i] исполняется при выборе i. */
  offerOptions?(labels: string[], intents: Intent[]): void;
  /** Текущие настройки. */
  settings: Settings;
}

/** Инструмент каталога для LLM: имя + сигнатура аргументов + описание. */
export interface SkillTool {
  sig: string;
  desc: string;
  dangerous?: boolean;
}

/** Шаг пользовательской команды/навыка — вызов инструмента каталога. */
export interface StepDef {
  action: string;
  args?: Record<string, unknown>;
  confirm?: boolean;
}

export interface Skill {
  /** Уникальный id — им же включается/выключается в настройках. */
  id: string;
  name: string;
  desc: string;
  /**
   * Быстрый распознаватель: вызывается ДО регулярок brain.ts.
   * Пользовательские команды должны бить системные однословные захваты.
   */
  match?(text: string): Intent | null;
  /** Инструменты, добавляемые в каталог LLM. */
  tools?: SkillTool[];
  /** Какие kind'ы интентов обслуживает exec() (для диспетчеризации ядра). */
  kinds?: string[];
  /** Исполнитель новых kind'ов; true — команда обработана. */
  exec?(intent: Intent, ctx: SkillContext): Promise<boolean>;
  /** Блок текста для системного промта LLM (например, выученные факты). */
  promptBlock?(): string | Promise<string>;
  /** Одноразовая инициализация после регистрации (подписки на события Rust). */
  init?(ctx: SkillContext): void;
}
