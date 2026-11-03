/**
 * Этап 6: цепочки действий (мини-агент).
 * Модель (или пользовательская команда, или TOML-навык) возвращает массив
 * шагов — исполняем последовательно полным конвейером ядра: с подтверждениями
 * опасных шагов и остановкой при отмене/ошибке.
 */

import { chainCancelledNow, resetChainCancel } from "../core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

function stepsOf(intent: Intent): Intent[] {
  return Array.isArray(intent.steps) ? intent.steps : [];
}

// экспорт — для тестов (vitest, без Tauri)
export const skill: Skill = {
  id: "chains",
  get name() { return L("Цепочки действий", "Action chains"); },
  get desc() {
    return L(
      "несколько шагов на одну фразу — «найди отчёт, открой и сделай скриншот»",
      "several steps per phrase — «find the report, open it and take a screenshot»",
    );
  },

  kinds: ["chain"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    const steps = stepsOf(intent);
    if (!steps.length) return false;
    const label = String(intent.params.label ?? "").trim();
    const total = steps.length;
    const ruSteps = `${total} шаг${total === 1 ? "" : total < 5 ? "а" : "ов"}`;
    const enSteps = `${total} ${total === 1 ? "step" : "steps"}`;
    ctx.reply(
      label
        ? L(`Выполняю «${label}» — ${ruSteps}.`, `Running «${label}» — ${enSteps}.`)
        : L(`Понял — план из ${ruSteps}. Начинаю.`, `Got it — a plan of ${enSteps}. Starting.`),
      "ok",
    );
    let done = 0;
    for (let i = 0; i < steps.length; i++) {
      resetChainCancel();
      const step = steps[i];
      if (!step || !step.kind) {
        ctx.addMsg("artus", L(`Шаг ${i + 1}: не понял — пропускаю.`, `Step ${i + 1}: not understood — skipping.`), "error");
        continue;
      }
      ctx.addMsg("artus", L(`Шаг ${i + 1} из ${total}: ${step.kind}`, `Step ${i + 1} of ${total}: ${step.kind}`), "progress");
      try {
        await ctx.runIntent(step);
      } catch (e) {
        ctx.reply(L(`Остановился на шаге ${i + 1} (${step.kind}): ${e}`, `Stopped at step ${i + 1} (${step.kind}): ${e}`), "error");
        return true;
      }
      // отменённый шаг не считаем выполненным: раньше «выполнено 2 из 5»
      // звучало при одном фактически исполненном
      if (chainCancelledNow()) {
        ctx.reply(
          L(
            `Остановился: выполнено ${done} из ${total}. Скажите «${label || "продолжай"}» заново, если нужно.`,
            `Stopped: ${done} of ${total} done. Say «${label || "continue"}» again if needed.`,
          ),
          "",
        );
        return true;
      }
      done++;
    }
    if (done === total) {
      ctx.reply(
        label
          ? L(`«${label}» — готово, все ${ruSteps} выполнены.`, `«${label}» — done, all ${enSteps} completed.`)
          : L(`Готово: ${ruSteps}.`, `Done: ${enSteps}.`),
        "ok",
        L("Готово", "Done"),
      );
    }
    return true;
  },
};

registerSkill(skill);
