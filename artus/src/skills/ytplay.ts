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

  kinds: ["ytPlay", "ytNext", "twitchPick", "siteClose"],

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
    // «закрой вкладку твич/ютуб», «закрой канал/стрим/видео <имя> на твиче/
    // ютубе», «закрой все вкладки твича»: закрытие вкладок сайта в управляемом
    // Firefox. Без имени и с несколькими вкладками — окно выбора (тот же
    // механизм, что у каналов); «все» закрывает все вкладки сайта. Реплики в
    // женском роде — gender.ts сам подставит мужской под выбранный голос.
    if (intent.kind === "siteClose") {
      const site = String(intent.params.site ?? "Twitch");
      const isTwitch = site === "Twitch";
      const siteRe = isTwitch ? /twitch\.tv/i : /(?:youtube\.com|youtu\.be)/i;
      const siteLabel = isTwitch ? "Twitch" : "YouTube";
      const channel = String(intent.params.channel ?? "").trim();
      const raw = String(intent.params.raw ?? "").trim();
      const closeAll = intent.params.all === true;
      const exactUrl = String(intent.params.url ?? "").trim(); // выбор из окна
      const norm = (x: string): string => x.toLowerCase().replace(/_/g, "");
      const names = [channel, raw].filter((s) => s).map((s) => s.toLowerCase());
      ctx.typing(true);
      try {
        const tabs = await invoke<{ index: number; title: string; url: string }[]>("browser_tabs");
        const siteTabs = tabs.filter((t) => siteRe.test(t.url));
        if (exactUrl) {
          const tab = siteTabs.find((t) => t.url === exactUrl);
          if (!tab) {
            ctx.reply(L("Эта вкладка уже закрыта.", "That tab is already closed."), "");
            return true;
          }
          await invoke("browser_close_tab", { query: tab.url });
          ctx.reply(L(`Вкладку ${siteLabel} закрыла.`, `Closed the ${siteLabel} tab.`), "");
          return true;
        }
        let targets = siteTabs;
        if (names.length) {
          targets = siteTabs.filter((t) => {
            // канал: сегмент адреса (twitch.tv/<login>, youtube.com/@<handle>)
            const m = t.url.match(/(?:twitch\.tv|youtube\.com)\/(?:@|c\/|user\/|channel\/)?([A-Za-z0-9_]+)/i);
            const byUrl = m !== null && m !== undefined && names.some((n) => norm(m[1]) === norm(n));
            const byTitle = names.some((n) => t.title.toLowerCase().includes(n));
            return byUrl || byTitle;
          });
          if (!targets.length) {
            ctx.reply(
              L(
                `На ${isTwitch ? "Twitch" : "YouTube"} «${raw || channel}» сейчас не открыт.`,
                `Nothing for “${raw || channel}” is open on ${siteLabel}.`,
              ),
              "",
            );
            return true;
          }
        }
        if (!targets.length) {
          ctx.reply(L(`Открытых вкладок ${siteLabel} нет.`, `There are no open ${siteLabel} tabs.`), "");
          return true;
        }
        if (!names.length && !closeAll && targets.length > 1) {
          // несколько вкладок сайта без имени — переспрашиваем окном выбора
          ctx.addMsg(
            "artus",
            targets.map((t, i) => `${i + 1}. ${t.title || t.url}`).join("\n"),
            "ok",
          );
          ctx.reply(
            L(`Вкладок ${siteLabel} несколько — назовите номер или выберите в окне.`, `Several ${siteLabel} tabs are open — say the number or pick one in the window.`),
            "",
            L(`Вкладок ${siteLabel} несколько, назовите номер`, `Several ${siteLabel} tabs, say the number`),
          );
          ctx.offerOptions?.(
            targets.map((t) => t.title || t.url),
            targets.map((t) => ({ kind: "siteClose", params: { site, url: t.url }, reply: "" })),
          );
          return true;
        }
        for (const t of targets) {
          await invoke("browser_close_tab", { query: t.url });
        }
        const n = targets.length;
        if (names.length) {
          ctx.reply(
            L(`На ${siteLabel} «${raw || channel}» закрыла.`, `Closed “${raw || channel}” on ${siteLabel}.`),
            "",
            L("Стрим закрыла", "Stream closed"),
          );
        } else if (n === 1) {
          ctx.reply(L(`Вкладку ${siteLabel} закрыла.`, `Closed the ${siteLabel} tab.`), "", L("Вкладку закрыла", "Tab closed"));
        } else {
          ctx.reply(L(`Закрыла вкладок ${siteLabel}: ${n}.`, `Closed ${n} ${siteLabel} tabs.`), "", L("Вкладки закрыла", "Tabs closed"));
        }
        return true;
      } catch (e) {
        ctx.reply(String(e), "error");
        return true;
      } finally {
        ctx.typing(false);
      }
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
