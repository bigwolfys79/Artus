/**
 * Этап 8: пользовательские команды.
 * «Артус, это называется "работа"» (в умном режиме) или через ⚙: связка
 * «фраза → набор шагов». Матчится ДО системных регулярок — пользовательские
 * триггеры главнее. Команды со стартовым флагом выполняются при запуске.
 */

import type { Intent } from "../brain";
import { CORE_ACTIONS } from "../brain";
import { L } from "../i18n";
import { registerSkill, skillActions } from "./registry";
import type { Skill, SkillContext, StepDef } from "./types";

export interface UserCommand {
  name: string;
  phrases: string[];
  steps: StepDef[];
  startup: boolean;
  created: number;
}

const KEY = "artus.userCommands";

function load(): UserCommand[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as UserCommand[];
  } catch {
    return [];
  }
}

function save(list: UserCommand[]): void {
  localStorage.setItem(KEY, JSON.stringify(list));
}

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?;:]+/g, "").replace(/\s+/g, " ").trim();
}

function lev(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m || !n) return m + n;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** Известное действие? (ядро + модули) */
function knownAction(a: string): boolean {
  return CORE_ACTIONS.has(a) || skillActions().has(a);
}

/** Шаг TOML/пользовательской команды → Intent для ядра. */
export function stepToIntent(step: StepDef, label: string): Intent | null {
  const action = String(step.action ?? "").trim();
  if (!knownAction(action)) return null;
  const params: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(step.args ?? {})) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") params[k] = v;
  }
  // напоминание из шага: ISO-строка → миллисекунды
  if (action === "reminder" && typeof params.at === "string") {
    const t = Date.parse(params.at);
    params.at = Number.isNaN(t) ? Date.now() : t;
  }
  // опасные шаги — стандартная формулировка подтверждения
  const DANGEROUS: Record<string, string> = {
    kill: L("Принудительно завершить процесс (шаг навыка)?", "Force-kill the process (skill step)?"),
    delete: L("Удалить безвозвратно (шаг навыка)?", "Delete permanently (skill step)?"),
    phoneCall: L("Набрать номер на телефоне (шаг навыка)?", "Dial the number on the phone (skill step)?"),
  };
  let confirm: string | undefined;
  if (action === "power" && ["shutdown", "restart", "sleep"].includes(String(params.action))) {
    confirm = L("Действие с питанием компьютера (шаг навыка)?", "Computer power action (skill step)?");
  } else if (DANGEROUS[action]) {
    confirm = DANGEROUS[action];
  } else if (step.confirm) {
    confirm = L(`Выполнить шаг «${action}» навыка «${label}»?`, `Run step «${action}» of skill «${label}»?`);
  }
  return { kind: action as Intent["kind"], params, confirm, reply: "" };
}

function findByName(name: string): UserCommand | null {
  const n = norm(name);
  return load().find((c) => norm(c.name) === n) ?? null;
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "userCommands",
  get name() { return L("Свои команды", "My commands"); },
  get desc() {
    return L(
      "свои фразы-триггеры с набором действий (создаются голосом или в ⚙)",
      "custom trigger phrases with action sets (created by voice or in ⚙)",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    // управление командами
    if (/^(мои команды|список команд|какие команды( я задал| у меня есть)?)$/.test(t)) {
      return { kind: "myCommands", params: {}, reply: "" };
    }
    let m = t.match(/^удали команду\s+(.+)$/);
    if (m) return { kind: "delCommand", params: { name: m[1] }, reply: "" };
    m = t.match(/^(?:выполни|запусти) команду\s+(.+)$/);
    if (m) {
      const cmd = findByName(m[1]);
      if (cmd) return chainIntent(cmd);
    }
    // триггеры команд — точное/нечёткое/подстрока (многословные фразы)
    for (const cmd of load()) {
      for (const phrase of cmd.phrases) {
        const p = norm(phrase);
        if (!p) continue;
        if (t === p) return chainIntent(cmd);
        // нечёткое совпадение только для фраз от 6 символов: раньше tol=1 на
        // четырёхбуквенных триггерах ловил «стол» вместо «стоп»
        const tol = p.length > 20 ? 3 : p.length > 12 ? 2 : 1;
        if (p.length >= 6 && lev(p, t) <= tol) return chainIntent(cmd);
        if (p.split(" ").length >= 2 && p.length >= 6 && t.includes(p)) return chainIntent(cmd);
      }
    }
    return null;
  },

  tools: [
    {
      sig: "saveCommand {name, phrases, actions}",
      get desc() {
        return L(
          'сохранить НОВУЮ команду пользователя: name — короткое имя; phrases — массив фраз-триггеров (русские, как их будет говорить пользователь); actions — массив шагов {action, args} из этого же каталога. Пример: пользователь сказал «запомни команду „работа“: открой браузер и включи погоду» → {"name":"работа", "phrases":["работа","начать работу"], "actions":[{"action":"openApp","args":{"name":"firefox"}},{"action":"weather","args":{}}]}',
          'save a NEW user command: name — a short name; phrases — array of trigger phrases (as the user will say them); actions — array of steps {action, args} from this same catalog. Example: the user said «remember the command „work“: open the browser and turn on the weather» → {"name":"work", "phrases":["work","start work"], "actions":[{"action":"openApp","args":{"name":"firefox"}},{"action":"weather","args":{}}]}',
        );
      },
    },
    {
      sig: "myCommands {}",
      get desc() { return L("показать сохранённые команды пользователя", "show the user's saved commands"); },
    },
    {
      sig: "delCommand {name}",
      get desc() { return L("удалить команду пользователя по имени", "delete a user command by name"); },
    },
  ],
  kinds: ["saveCommand", "myCommands", "delCommand"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "saveCommand": {
        const name = String(intent.params.name ?? "").trim();
        const phrases = (Array.isArray(intent.params.phrases) ? intent.params.phrases : [])
          .map((p) => String(p).trim()).filter(Boolean);
        const rawSteps = Array.isArray(intent.params.actions) ? intent.params.actions : [];
        if (!name || !phrases.length || !rawSteps.length) {
          ctx.reply(L("Не хватает деталей для команды: нужно имя, фраза-триггер и хотя бы один шаг.", "Not enough details for the command: I need a name, a trigger phrase and at least one step."), "error");
          return true;
        }
        const steps: StepDef[] = [];
        for (const s of rawSteps as StepDef[]) {
          if (knownAction(String(s?.action))) {
            steps.push({ action: String(s.action), args: s.args ?? {}, confirm: Boolean(s.confirm) });
          }
        }
        if (!steps.length) {
          ctx.reply(L("Шаги команды не распознал — используйте только известные инструменты.", "I couldn't recognize the command's steps — use only known tools."), "error");
          return true;
        }
        const list = load().filter((c) => norm(c.name) !== norm(name));
        list.push({ name, phrases, steps, startup: false, created: Date.now() });
        save(list);
        ctx.reply(
          L(
            `Команду «${name}» сохранил: ${steps.length} шаг${steps.length === 1 ? "" : steps.length < 5 ? "а" : "ов"}. Говорите «${phrases[0]}».`,
            `Saved the «${name}» command: ${steps.length} step${steps.length === 1 ? "" : "s"}. Say «${phrases[0]}».`,
          ),
          "ok",
          L(`Команду ${name} сохранил`, `Saved the ${name} command`),
        );
        return true;
      }
      case "myCommands": {
        const list = load();
        if (!list.length) {
          ctx.reply(L("Своих команд пока нет. В умном режиме скажите: «запомни команду „работа“: открой почту и погоду».", "No custom commands yet. In smart mode say: «remember the command „work“: open mail and weather»."), "");
        } else {
          ctx.addMsg(
            "artus",
            list.map((c) => `• «${c.name}» (${c.phrases.join(", ")}) — ${c.steps.map((s) => s.action).join(" → ")}${c.startup ? L(" · автозапуск", " · autostart") : ""}`).join("\n"),
            "ok",
          );
          ctx.reply("", "ok", L(`Сохранённых команд: ${list.length}`, `Saved commands: ${list.length}`));
        }
        return true;
      }
      case "delCommand": {
        const name = String(intent.params.name ?? "").trim();
        const list = load().filter((c) => norm(c.name) !== norm(name));
        if (list.length === load().length) {
          ctx.reply(L(`Команду «${name}» не нашёл.`, `I couldn't find the «${name}» command.`), "");
        } else {
          save(list);
          ctx.reply(L(`Команду «${name}» удалил.`, `Deleted the «${name}» command.`), "ok", L("Команду удалил", "Command deleted"));
        }
        return true;
      }
      default:
        return false;
    }
  },
};

function chainIntent(cmd: UserCommand): Intent {
  return {
    kind: "chain",
    params: { label: cmd.name },
    steps: cmd.steps.map((s) => stepToIntent(s, cmd.name)).filter(Boolean) as Intent[],
    reply: "",
  };
}

/** Команды с автозапуском — вызывает main после старта приложения (из очереди фраз). */
export function runStartupCommands(run: (intent: Intent) => Promise<void>): Promise<void> {
  return (async () => {
    for (const cmd of load().filter((c) => c.startup)) {
      const intent = chainIntent(cmd);
      if (intent.steps?.length) await run(intent);
    }
  })();
}

/** Доступ к командам для модулей-родственников (будильники/рутины, настройки). */
export function allCommands(): UserCommand[] {
  return load();
}

export function setStartup(name: string, on: boolean): void {
  const list = load();
  const c = list.find((x) => norm(x.name) === norm(name));
  if (c) {
    c.startup = on;
    save(list);
  }
}

export function deleteCommand(name: string): void {
  save(load().filter((c) => norm(c.name) !== norm(name)));
}

/** Выполнить команду по имени (для рутин этапа 13). */
export function runCommandByName(name: string): Intent | null {
  const cmd = findByName(name);
  return cmd ? chainIntent(cmd) : null;
}

registerSkill(skill);
