/**
 * Этап 7: диктовка в активное окно.
 * «Артус, диктуй» — Rust печатает распознанное прямо в приложение в фокусе
 * (whisper + enigo, см. dictation.rs). Стоп — голосом («хватит диктовать»),
 * кнопкой в чате или Ctrl+Alt+D.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?]+$/g, "").trim();
}

let ctxRef: SkillContext | null = null;
let on = false;

async function start(ctx: SkillContext): Promise<void> {
  try {
    await invoke("dictation_start", {
      device: ctx.settings.micDevice || null,
      model: ctx.settings.sttModel,
      gpu: ctx.settings.sttGpu,
    });
    // dictation_start гасит wake word — запомним, чтобы вернуть после
    wasWake = ctx.settings.wakeMode;
    ctx.settings.wakeMode = false;
    on = true;
    // ответ даст событие "dictation" type=started (оно и озвучит подсказку)
  } catch (e) {
    ctx.reply(`Диктовка не запустилась: ${e}`, "error");
  }
}

async function stop(ctx: SkillContext): Promise<void> {
  try {
    await invoke("dictation_stop");
  } catch (e) {
    ctx.reply(String(e), "error");
  }
  if (wasWake) {
    // возвращаем голосовую активацию, которую гасили ради микрофона
    void invoke("stt_start", {
      device: ctx.settings.micDevice || null,
      model: ctx.settings.sttModel,
      gpu: ctx.settings.sttGpu,
    }).catch(() => {});
    ctx.settings.wakeMode = true;
  }
  wasWake = false;
  on = false;
}

let wasWake = false;

const skill: Skill = {
  id: "dictation",
  name: "Диктовка",
  desc: "«диктуй» — голос печатается в активное окно; Ctrl+Alt+D или «хватит диктовать»",

  match(text: string): Intent | null {
    const t = norm(text);
    if (/^(диктуй|начни диктовку|запиши под диктовку|печатай( за мной)?)$/.test(t)) {
      return { kind: "dictationStart", params: {}, reply: "" };
    }
    if (/^(хватит диктовать|стоп диктовка|конец диктовки|закончи диктовку|выключи диктовку)$/.test(t)) {
      return { kind: "dictationStop", params: {}, reply: "" };
    }
    return null;
  },

  tools: [
    { sig: "dictationStart {}", desc: "включить режим диктовки: речь пользователя печатается в активное окно" },
    { sig: "dictationStop {}", desc: "выключить режим диктовки" },
  ],
  kinds: ["dictationStart", "dictationStop"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind === "dictationStart") {
      if (on) {
        ctx.reply("Диктовка уже идёт.", "");
      } else {
        await start(ctx);
      }
      return true;
    }
    if (intent.kind === "dictationStop") {
      await stop(ctx);
      return true;
    }
    return false;
  },

  /** События диктовки из Rust: статус, напечатанный текст, ошибки. */
  init(ctx: SkillContext): void {
    ctxRef = ctx;
    void listen<{ type: string; message?: string; text?: string }>("dictation", (e) => {
      const p = e.payload;
      if (p.type === "started") {
        ctx.addMsg("artus", "🎤 Диктую в активное окно. «хватит диктовать» или Ctrl+Alt+D — остановить.", "ok");
        ctx.reply("", "ok", "Готова слушать, диктуйте");
      } else if (p.type === "stopped") {
        ctx.addMsg("artus", "Диктовка завершена.", "ok");
        ctx.reply("", "ok", "Диктовку закончила");
      } else if (p.type === "hotkey") {
        // Ctrl+Alt+D: запускаем/останавливаем с текущими настройками
        if (on) void stop(ctx);
        else void start(ctx);
      } else if (p.type === "error") {
        ctx.reply(`Диктовка: ${p.message ?? "ошибка"}`, "error");
      }
    });
  },
};

export function dictationActive(): boolean {
  return on;
}

void ctxRef; // используется в init-замыкании

registerSkill(skill);
