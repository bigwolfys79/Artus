/**
 * Этап 7: диктовка в активное окно.
 * «Артус, диктуй» — Rust печатает распознанное прямо в приложение в фокусе
 * (whisper + enigo, см. dictation.rs). Стоп — голосом («хватит диктовать»),
 * кнопкой в чате или Ctrl+Alt+D.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[!.,?]+$/g, "").trim();
}

let unlisten: (() => void) | null = null;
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
    ctx.reply(L(`Диктовка не запустилась: ${e}`, `Dictation did not start: ${e}`), "error");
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

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "dictation",
  get name() { return L("Диктовка", "Dictation"); },
  get desc() {
    return L(
      "«диктуй» — голос печатается в активное окно; Ctrl+Alt+D (меняется в ⚙) или «хватит диктовать»",
      "«dictate» — your speech is typed into the active window; Ctrl+Alt+D (rebindable in ⚙) to stop",
    );
  },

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
    {
      sig: "dictationStart {}",
      get desc() {
        return L(
          "включить режим диктовки: речь пользователя печатается в активное окно",
          "start dictation mode: the user's speech is typed into the active window",
        );
      },
    },
    { sig: "dictationStop {}", get desc() { return L("выключить режим диктовки", "stop dictation mode"); } },
  ],
  kinds: ["dictationStart", "dictationStop"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind === "dictationStart") {
      if (on) {
        ctx.reply(L("Диктовка уже идёт.", "Dictation is already running."), "");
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

  /** События диктовки из Rust: статус, напечатанный текст, ошибки.
   *  unlisten хранится и переустанавливается при повторном init (HMR/повторный
   *  запуск): иначе слушатели накапливались — дубли сообщений в чат. */
  init(ctx: SkillContext): void {
    unlisten?.();
    void listen<{ type: string; message?: string; text?: string }>("dictation", (e) => {
      const p = e.payload;
      if (p.type === "started") {
        ctx.addMsg(
          "artus",
          L(
            "🎤 Диктую в активное окно. «хватит диктовать» или Ctrl+Alt+D — остановить.",
            "🎤 Dictating into the active window. Ctrl+Alt+D — stop.",
          ),
          "ok",
        );
        ctx.reply("", "ok", L("Готова слушать, диктуйте", "Ready to listen — go ahead"));
      } else if (p.type === "stopped") {
        ctx.addMsg("artus", L("Диктовка завершена.", "Dictation finished."), "ok");
        ctx.reply("", "ok", L("Диктовку закончила", "Done dictating"));
      } else if (p.type === "hotkey") {
        // Ctrl+Alt+D: запускаем/останавливаем с текущими настройками
        if (on) void stop(ctx);
        else void start(ctx);
      } else if (p.type === "error") {
        ctx.reply(L(`Диктовка: ${p.message ?? "ошибка"}`, `Dictation: ${p.message ?? "error"}`), "error");
      }
    }).then((off) => {
      unlisten = off;
    });
  },
};

export function dictationActive(): boolean {
  return on;
}

registerSkill(skill);
