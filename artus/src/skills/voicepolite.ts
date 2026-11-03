/**
 * Этап 18: вежливый голос — режим шёпота и команды громкости ГОЛОСА ассистента.
 * «шёпот», «говори тише/громче», «обычная громкость» — меняют speechVolume
 * в настройках (переживает перезапуск), применяется со следующей фразы
 * (текущая уже синтезирована — это честно озвучивается).
 * Системную громкость (музыка/фильмы) не трогаем — за неё отвечает brain.ts
 * («сделай потише»); фразы сознательно разведены, матчеры не пересекаются.
 * Максимальное логирование: каждый запрос — в журнал (voicepolite:volume),
 * даже если громкость уже была такой.
 */

import type { Intent } from "../brain";
import { saveSettings } from "../settings";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

type VolMode = "whisper" | "quieter" | "louder" | "normal";

const MIN_VOL = 0.1;
const MAX_VOL = 1.0;
// шёпот — громкость из ползунка ⚙ (whisperVolume, по умолчанию 20%):
// пользователь настраивает её руками, голосовая команда применяет её
const DEFAULT_WHISPER_VOL = 0.2;
const NORMAL_VOL = 0.7;
const STEP = 0.2;

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "voicepolite",
  get name() { return L("Вежливый голос (шёпот)", "Polite voice (whisper)"); },
  get desc() {
    return L(
      "«шёпот», «говори тише/громче» — громкость голоса ассистента",
      "«whisper», «speak quieter/louder» — the assistant's voice volume",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);
    const mode: VolMode | null =
      /^(ш[её]пот|говори ш[её]потом|ш[её]потом)$/.test(t) ? "whisper" :
      /^(говори тише|говори потише|голос тише|голосом тише)$/.test(t) ? "quieter" :
      /^(говори громче|говори погромче|голос громче|голосом громче)$/.test(t) ? "louder" :
      /^(обычная громкость|стандартная громкость|говори нормально|говори как обычно)$/.test(t) ? "normal" :
      // английские команды (этап 33)
      /^(whisper|speak (more )?softly|quiet voice)$/.test(t) ? "whisper" :
      /^(speak quieter|quieter( voice|, please)?|turn your voice down)$/.test(t) ? "quieter" :
      /^(speak (louder|up)|louder( voice)?|turn your voice up)$/.test(t) ? "louder" :
      /^(normal volume|usual volume|speak normally)$/.test(t) ? "normal" :
      null;
    return mode ? { kind: "voiceVolume", params: { mode }, reply: "" } : null;
  },

  tools: [
    {
      sig: "voiceVolume {mode}",
      get desc() {
        return L(
          'громкость голоса ассистента: mode — "whisper" (шёпот) | "quieter" (тише) | "louder" (громче) | "normal" (обычная)',
          'the assistant\'s voice volume: mode — "whisper" | "quieter" | "louder" | "normal"',
        );
      },
    },
  ],
  kinds: ["voiceVolume"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind !== "voiceVolume") return false;
    const mode = String(intent.params.mode ?? "whisper") as VolMode;

    const s = ctx.settings; // живой объект ядра: правка + сохранение
    const old = s.speechVolume;
    let next = old;
    let chat: string;
    if (mode === "whisper") {
      next = Number(s.whisperVolume ?? DEFAULT_WHISPER_VOL);
      if (!Number.isFinite(next) || next <= 0) next = DEFAULT_WHISPER_VOL;
      chat = L("Хорошо, перехожу на шёпот — буду говорить тише.", "Switching to whisper — I will speak softly.");
    } else if (mode === "quieter") {
      next = Math.max(MIN_VOL, old - STEP);
      chat = next === old
        ? L("Тише уже некуда — это мой самый тихий голос.", "That is already my quietest voice.")
        : L("Хорошо, стану говорить тише.", "All right, I will speak more quietly.");
    } else if (mode === "louder") {
      next = Math.min(MAX_VOL, old + STEP);
      chat = next === old
        ? L("Громче уже некуда.", "I cannot get any louder.")
        : L("Хорошо, стану говорить громче.", "All right, I will speak louder.");
    } else {
      next = NORMAL_VOL;
      chat = L("Возвращаю обычную громкость.", "Back to normal volume.");
    }

    s.speechVolume = Math.round(next * 100) / 100;
    saveSettings(s);

    ctx.logChat(
      "artus",
      L(
        `Громкость голоса: ${old.toFixed(2)} → ${s.speechVolume.toFixed(2)} (${mode})${s.nightWhisper ? ", включён ночной шёпот" : ""}`,
        `Voice volume: ${old.toFixed(2)} → ${s.speechVolume.toFixed(2)} (${mode})${s.nightWhisper ? ", night whisper is on" : ""}`,
      ),
      true,
      "voicepolite:volume",
    );
    ctx.reply(chat, "ok", chat);
    return true;
  },
};

registerSkill(skill);
