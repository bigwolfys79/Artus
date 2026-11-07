/**
 * Реестр модулей (skills): единая точка сборки.
 * Ядро (main.ts, llm.ts) спрашивает реестр: матчеры, инструменты для LLM,
 * исполнители, блоки промта. Включённость модуля хранится в localStorage.
 */

import type { Intent } from "../brain";
import type { Skill, SkillContext, SkillTool } from "./types";

const MODULES: Skill[] = [];

export function registerSkill(skill: Skill): void {
  if (MODULES.some((m) => m.id === skill.id)) {
    // молчаливый пропуск скрывал опечатку в id нового модуля — скилл просто
    // не появлялся в ⚙; предупреждаем, чтобы такое замечали сразу
    console.warn(`registerSkill: дубликат id «${skill.id}» — модуль пропущен`);
    return;
  }
  MODULES.push(skill);
}

/** Убрать модули с id, начинающимся на префикс (перезагрузка TOML-навыков). */
export function unregisterByPrefix(prefix: string): void {
  for (let i = MODULES.length - 1; i >= 0; i--) {
    if (MODULES[i].id.startsWith(prefix)) MODULES.splice(i, 1);
  }
}

const ONOFF_KEY = "artus.skills.off";

// Кэш с TTL: раньше disabledSet() делал JSON.parse(localStorage) на каждый
// вызов isSkillOn — до ~13 раз на одну фразу. TTL в 1 секунду сохраняет
// кросс-оконную согласованность (переключение в настройках подхватится мгновенно).
let offCache: { set: Set<string>; at: number } | null = null;
const OFF_TTL_MS = 1000;

function disabledSet(): Set<string> {
  if (offCache && Date.now() - offCache.at < OFF_TTL_MS) return offCache.set;
  let set: Set<string>;
  try {
    set = new Set(JSON.parse(localStorage.getItem(ONOFF_KEY) ?? "[]") as string[]);
  } catch {
    set = new Set();
  }
  offCache = { set, at: Date.now() };
  return set;
}

export function isSkillOn(id: string): boolean {
  return !disabledSet().has(id);
}

export function setSkillOn(id: string, on: boolean): void {
  const off = disabledSet();
  if (on) off.delete(id);
  else off.add(id);
  localStorage.setItem(ONOFF_KEY, JSON.stringify([...off]));
  offCache = null; // сброс кэша — следующее чтение увидит новое значение
}

export function allSkills(): Skill[] {
  return MODULES;
}

/** Первый сработавший матчер включённых модулей (приоритет — порядок регистрации). */
export function skillMatch(text: string): Intent | null {
  for (const m of MODULES) {
    if (m.match && isSkillOn(m.id)) {
      try {
        const intent = m.match(text);
        if (intent) return intent;
      } catch (e) {
        console.error(`skill ${m.id} match:`, e);
      }
    }
  }
  return null;
}

/** Инструменты всех включённых модулей — дополнение к системному каталогу LLM. */
export function skillTools(): SkillTool[] {
  return MODULES.filter((m) => isSkillOn(m.id)).flatMap((m) => m.tools ?? []);
}

// In-flight дедупликация по kind: двойной вызов той же команды в параллели
// (двойной клик по подсказке, дубль STT-события) уходил в сеть/озвучку дважды.
// Обычные повторные фразы не страдают: пользовательский ввод сериализован
// userTaskQueue, совпадение возможно только при реальном параллельном дубле.
const inflight = new Map<string, Promise<boolean>>();

/** Исполнитель модуля для данного kind'а (первый, кто заявлял такой kind). */
export function skillExecutor(kind: string): ((i: Intent, ctx: SkillContext) => Promise<boolean>) | null {
  for (const m of MODULES) {
    if (m.exec && isSkillOn(m.id) && (m.kinds ?? []).includes(kind)) {
      const exec = m.exec;
      return (i: Intent, ctx: SkillContext): Promise<boolean> => {
        const cur = inflight.get(kind);
        if (cur) return cur;
        const p = exec(i, ctx).finally(() => {
          if (inflight.get(kind) === p) inflight.delete(kind);
        });
        inflight.set(kind, p);
        return p;
      };
    }
  }
  return null;
}

/** Все действия, объявленные модулями (для валидации TOML-навыков и LLM-схемы). */
export function skillActions(): Set<string> {
  return new Set(skillTools().map((t) => t.sig.split(" ")[0]));
}

/** Блоки системного промта от модулей (память фактов и т.п.). */
export async function skillPromptBlocks(): Promise<string> {
  const parts: string[] = [];
  for (const m of MODULES) {
    if (m.promptBlock && isSkillOn(m.id)) {
      try {
        const block = await m.promptBlock();
        if (block) parts.push(block);
      } catch {
        // блок промта не критичен
      }
    }
  }
  return parts.join("\n");
}
