/**
 * «Включи музыку на ютубе / на твиче» — сразу играет первый результат
 * (Rust: yt.rs — YouTube из страницы поиска, Twitch через GQL).
 * Во время воспроизведения «следующий» / «дальше» / «пропусти» — включает
 * следующий результат по тому же запросу.
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

// контекст последнего воспроизведения: «следующий» листает его же
let lastPlay: { query: string; site: string; fallback: string } | null = null;
let skipIndex = 0;

/** Подмена контекста — только для state-тестов (vitest): ветки «дальше». */
export function setLastPlayForTest(v: typeof lastPlay): void {
  lastPlay = v;
}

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
      skip > 0 ? L(`Следующий: «${title}»`, `Next: «${title}»`) : L(`Включаю: «${title}» на ${play.site}`, `Playing: «${title}» on ${play.site}`),
      "ok",
      skip > 0 ? L("Включаю следующий", "Playing the next one") : L("Включаю", "Playing"),
    );
  } catch (e) {
    // [no-more] — стабильный код бэкенда (плейлист кончился); подстрока — фолбэк
    const raw = String(e);
    const done = raw.includes("[no-more]") || /больше нечего|nothing more to play/.test(raw);
    if (skip > 0 || done) {
      // «следующий» иссяк — дальше листать нечего, поиск не открываем
      ctx.reply(L("Это был последний — больше не нашёл по запросу «" + play.query + "».", "That was the last one — nothing more found for «" + play.query + "»."), "");
      if (skip > 0) skipIndex = Math.max(0, skipIndex - 1);
      return;
    }
    // первый результат вытащить не удалось — открываем страницу результатов
    ctx.addMsg("artus", L(`Не смог выбрать ${play.site === "Twitch" ? "канал" : "ролик"} (${e}) — открыл поиск.`, `Couldn't pick a ${play.site === "Twitch" ? "channel" : "video"} (${e}) — opened the search.`), "progress");
    if (play.fallback) await openUrl(play.fallback);
    ctx.reply(L(`Ищу «${play.query}» на ${play.site} — выберите вручную.`, `Searching «${play.query}» on ${play.site} — pick one manually.`), "");
  } finally {
    ctx.typing(false);
  }
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "ytplay",
  get name() { return L("YouTube/Twitch — включить", "YouTube/Twitch — play"); },
  get desc() {
    return L(
      "«включи музыку на ютубе (на твиче)» — сразу играет; «следующий» — переключает",
      "«play music on YouTube (on Twitch)» — plays right away; «next» — switches",
    );
  },

  kinds: ["ytPlay", "ytNext", "twitchPick"],

  tools: [
    {
      sig: "ytPlay {query, site}",
      get desc() {
        return L(
          "включить музыку/видео/стрим сразу БЕЗ страницы результатов: query — что искать; site = youtube (по умолчанию) | twitch. «включи что-нибудь спокойное» → ytPlay {query:\"спокойная музыка\"}",
          "play music/video/a stream right away WITHOUT a results page: query — what to search; site = youtube (default) | twitch",
        );
      },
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
    // «открой канал на твиче самойлов»: кандидаты → окно выбора с номерами.
    // Единственный/точный кандидат (сопоставление без учёта «_») — сразу играем.
    if (intent.kind === "twitchPick") {
      const q = String(intent.params.query ?? "").trim();
      if (!q) return false;
      const norm = (x: string): string => x.toLowerCase().replace(/_/g, "");
      ctx.typing(true);
      try {
        const cands = await invoke<{ login: string; name: string; live: boolean; viewers: number }[]>(
          "twitch_search_candidates",
          { query: q },
        );
        if (!cands.length) {
          ctx.reply(L("На Twitch такого канала не нашёл.", "No such channel found on Twitch."), "");
          return true;
        }
        const exact = cands.find((c) => norm(c.login) === norm(q));
        if (cands.length === 1 || exact) {
          const login = (exact ?? cands[0]).login;
          lastPlay = { query: login, site: "Twitch", fallback: `https://www.twitch.tv/${login}` };
          skipIndex = 0;
          await play(ctx, lastPlay, 0);
          return true;
        }
        const top = cands.slice(0, 6);
        ctx.addMsg(
          "artus",
          top
            .map((c, i) => `${i + 1}. ${c.name}${c.live ? L(` — в эфире (${c.viewers})`, ` — live (${c.viewers})`) : ""}`)
            .join("\n"),
          "ok",
        );
        ctx.reply(
          L("Нашёл несколько каналов — назовите номер или выберите в окне.", "I found several channels — say the number or pick one in the window."),
          "",
          L("Нашёл несколько каналов, назовите номер", "Several channels found, say the number"),
        );
        // окно выбора + голосовые номера: intents[i] исполняется при выборе i
        ctx.offerOptions?.(
          top.map((c) => c.login),
          top.map((c) => ({ kind: "twitchPick", params: { query: c.login }, reply: "" })),
        );
        return true;
      } catch (e) {
        ctx.reply(String(e), "error");
        return true;
      } finally {
        ctx.typing(false);
      }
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
