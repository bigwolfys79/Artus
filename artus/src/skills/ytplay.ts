/**
 * «Включи музыку на ютубе / на твиче» — сразу играет первый результат
 * (Rust: yt.rs — YouTube из страницы поиска, Twitch через GQL).
 * Во время воспроизведения «следующий» / «дальше» / «пропусти» — включает
 * следующий результат по тому же запросу.
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Intent } from "../brain";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

// контекст последнего воспроизведения: «следующий» листает его же
let lastPlay: { query: string; site: string; fallback: string } | null = null;
let skipIndex = 0;

const NEXT_RE =
  /^(следующий|следующее|дальше|другой|другое|следующий трек|следующее видео|следующий ролик|пропусти|пропустить|не это|следующая|ещё|еще)$/;

async function play(
  ctx: SkillContext,
  play: { query: string; site: string; fallback: string },
  skip: number,
): Promise<void> {
  ctx.typing(true);
  try {
    const title =
      play.site === "Twitch"
        ? await invoke<string>("twitch_play", { query: play.query, skip })
        : await invoke<string>("yt_play", { query: play.query, skip });
    ctx.reply(
      skip > 0 ? `Следующий: «${title}»` : `Включаю: «${title}» на ${play.site}`,
      "ok",
      skip > 0 ? "Включаю следующий" : "Включаю",
    );
  } catch (e) {
    const done = String(e).includes("больше нечего");
    if (skip > 0 || done) {
      // «следующий» иссяк — дальше листать нечего, поиск не открываем
      ctx.reply("Это был последний — больше не нашёл по запросу «" + play.query + "».", "");
      if (skip > 0) skipIndex = Math.max(0, skipIndex - 1);
      return;
    }
    // первый результат вытащить не удалось — открываем страницу результатов
    ctx.addMsg("artus", `Не смог выбрать ${play.site === "Twitch" ? "канал" : "ролик"} (${e}) — открыл поиск.`, "progress");
    if (play.fallback) await openUrl(play.fallback);
    ctx.reply(`Ищу «${play.query}» на ${play.site} — выберите вручную.`, "");
  } finally {
    ctx.typing(false);
  }
}

const skill: Skill = {
  id: "ytplay",
  name: "YouTube/Twitch — включить",
  desc: "«включи музыку на ютубе (на твиче)» — сразу играет; «следующий» — переключает",

  kinds: ["ytPlay", "ytNext"],

  tools: [
    {
      sig: "ytPlay {query, site}",
      desc: "включить музыку/видео/стрим сразу БЕЗ страницы результатов: query — что искать; site = youtube (по умолчанию) | twitch. «включи что-нибудь спокойное» → ytPlay {query:\"спокойная музыка\"}",
    },
  ],

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.,]+$/g, "").trim();
    if (NEXT_RE.test(t) && lastPlay) {
      return { kind: "ytNext", params: {}, reply: "" };
    }
    return null;
  },

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind === "ytNext") {
      if (!lastPlay) return false;
      skipIndex += 1;
      await play(ctx, lastPlay, skipIndex);
      return true;
    }
    // ytPlay
    const query = String(intent.params.query ?? "").trim();
    if (!query) return false;
    const site = String(intent.params.site ?? "YouTube");
    const fallback = String(intent.params.fallback ?? "");
    lastPlay = { query, site, fallback };
    skipIndex = 0;
    await play(ctx, lastPlay, 0);
    return true;
  },
};

registerSkill(skill);
