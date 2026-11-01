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
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

type VolMode = "whisper" | "quieter" | "louder" | "normal";

const MIN_VOL = 0.1;
const MAX_VOL = 1.0;
// шёпот — заметный скачок вниз: 0.4→0.3 на слух почти не отличить (приёмка 01.11)
const WHISPER_VOL = 0.2;
const NORMAL_VOL = 0.7;
const STEP = 0.2;

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

const skill: Skill = {
  id: "voicepolite",
  name: "Вежливый голос (шёпот)",
  desc: "«шёпот», «говори тише/громче» — громкость голоса ассистента",

  match(text: string): Intent | null {
    const t = norm(text);
    const mode: VolMode | null =
      /^(ш[её]пот|говори ш[её]потом|ш[её]потом)$/.test(t) ? "whisper" :
      /^(говори тише|говори потише|голос тише|голосом тише)$/.test(t) ? "quieter" :
      /^(говори громче|говори погромче|голос громче|голосом громче)$/.test(t) ? "louder" :
      /^(обычная громкость|стандартная громкость|говори нормально|говори как обычно)$/.test(t) ? "normal" :
      null;
    return mode ? { kind: "voiceVolume", params: { mode }, reply: "" } : null;
  },

  tools: [
    { sig: "voiceVolume {mode}", desc: 'громкость голоса ассистента: mode — "whisper" (шёпот) | "quieter" (тише) | "louder" (громче) | "normal" (обычная)' },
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
      next = WHISPER_VOL;
      chat = "Хорошо, перехожу на шёпот — буду говорить тише.";
    } else if (mode === "quieter") {
      next = Math.max(MIN_VOL, old - STEP);
      chat = next === old ? "Тише уже некуда — это мой самый тихий голос." : "Хорошо, стану говорить тише.";
    } else if (mode === "louder") {
      next = Math.min(MAX_VOL, old + STEP);
      chat = next === old ? "Громче уже некуда." : "Хорошо, стану говорить громче.";
    } else {
      next = NORMAL_VOL;
      chat = "Возвращаю обычную громкость.";
    }

    s.speechVolume = Math.round(next * 100) / 100;
    saveSettings(s);

    ctx.logChat(
      "artus",
      `Громкость голоса: ${old.toFixed(2)} → ${s.speechVolume.toFixed(2)} (${mode})${s.nightWhisper ? ", включён ночной шёпот" : ""}`,
      true,
      "voicepolite:volume",
    );
    ctx.reply(chat, "ok", chat);
    return true;
  },
};

registerSkill(skill);
