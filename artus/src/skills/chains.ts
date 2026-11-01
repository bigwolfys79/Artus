/**
 * Этап 6: цепочки действий (мини-агент).
 * Модель (или пользовательская команда, или TOML-навык) возвращает массив
 * шагов — исполняем последовательно полным конвейером ядра: с подтверждениями
 * опасных шагов и остановкой при отмене/ошибке.
 */

import { chainCancelledNow, resetChainCancel } from "../core";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

function stepsOf(intent: Intent): Intent[] {
  return Array.isArray(intent.steps) ? intent.steps : [];
}

const skill: Skill = {
  id: "chains",
  name: "Цепочки действий",
  desc: "несколько шагов на одну фразу — «найди отчёт, открой и сделай скриншот»",

  kinds: ["chain"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    const steps = stepsOf(intent);
    if (!steps.length) return false;
    const label = String(intent.params.label ?? "").trim();
    const total = steps.length;
    ctx.reply(
      label
        ? `Выполняю «${label}» — ${total} шаг${total === 1 ? "" : total < 5 ? "а" : "ов"}.`
        : `Понял — план из ${total} шаг${total === 1 ? "" : total < 5 ? "а" : "ов"}. Начинаю.`,
      "ok",
    );
    let done = 0;
    for (let i = 0; i < steps.length; i++) {
      resetChainCancel();
      const step = steps[i];
      if (!step || !step.kind) {
        ctx.addMsg("artus", `Шаг ${i + 1}: не понял — пропускаю.`, "error");
        continue;
      }
      ctx.addMsg("artus", `Шаг ${i + 1} из ${total}: ${step.kind}`, "progress");
      try {
        await ctx.runIntent(step);
      } catch (e) {
        ctx.reply(`Остановился на шаге ${i + 1} (${step.kind}): ${e}`, "error");
        return true;
      }
      // отменённый шаг не считаем выполненным: раньше «выполнено 2 из 5»
      // звучало при одном фактически исполненном
      if (chainCancelledNow()) {
        ctx.reply(
          `Остановился: выполнено ${done} из ${total}. Скажите «${label || "продолжай"}» заново, если нужно.`,
          "",
        );
        return true;
      }
      done++;
      if (chainCancelledNow()) {
        ctx.reply(
          `Остановился: выполнено ${done} из ${total}. Скажите «${label || "продолжай"}» заново, если нужно.`,
          "",
        );
        return true;
      }
    }
    if (done === total) {
      ctx.reply(
        label ? `«${label}» — готово, все ${total} шага выполнены.` : `Готово: ${total} шагов.`,
        "ok",
        "Готово",
      );
    }
    return true;
  },
};

registerSkill(skill);
