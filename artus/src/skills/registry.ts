/**
 * Реестр модулей (skills): единая точка сборки.
 * Ядро (main.ts, llm.ts) спрашивает реестр: матчеры, инструменты для LLM,
 * исполнители, блоки промта. Включённость модуля хранится в localStorage.
 */

import type { Intent } from "../brain";
import type { Skill, SkillContext, SkillTool } from "./types";

const MODULES: Skill[] = [];

export function registerSkill(skill: Skill): void {
  if (MODULES.some((m) => m.id === skill.id)) return;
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

/** Исполнитель модуля для данного kind'а (первый, кто заявлял такой kind). */
export function skillExecutor(kind: string): ((i: Intent, ctx: SkillContext) => Promise<boolean>) | null {
  for (const m of MODULES) {
    if (m.exec && isSkillOn(m.id) && (m.kinds ?? []).includes(kind)) {
      return m.exec;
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
