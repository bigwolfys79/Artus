/**
 * Этап 36: «кто стримит?» — статус отслеживаемых каналов Twitch и YouTube.
 * Twitch — Helix через App-токен (client_id/secret в secrets); YouTube — /live-трюк
 * без API-ключа. Ответ голосом: канал — игра, зрители. Кэш 90 с, чтобы подряд
 * идущие «кто стримит» не долбили API.
 * Подписки через OAuth (Twitch user token / Google) — подэтап B, отложено.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { getSecret } from "../secrets";
import { isNonRu } from "../tts";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface StreamItem {
  platform: string; // "twitch" | "youtube"
  channel: string;
  title: string;
  game: string;
  viewers: number;
  url: string;
}

const CACHE_TTL = 90_000;
let cache: { at: number; items: StreamItem[] } | null = null;

/** Сброс кэша — только для state-тестов (vitest). */
export function resetStreamsCacheForTest(): void {
  cache = null;
}

function cfg(ctx: SkillContext): { twitchLogins: string[]; ytChannels: string[]; clientId: string; clientSecret: string } | null {
  const twitchLogins = (ctx.settings.streamsTwitch ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const ytChannels = (ctx.settings.streamsYoutube ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (!twitchLogins.length && !ytChannels.length) {
    ctx.logChat("artus", L("Стримы: список каналов пуст", "Streams: no channels configured"), false, "streams:cfg");
    ctx.reply(L("Список каналов пуст. Добавьте каналы Twitch/YouTube в ⚙ (раздел «Стримы»).", "The channel list is empty. Add Twitch/YouTube channels in ⚙ (the «Streams» section)."), "");
    return null;
  }
  return {
    twitchLogins,
    ytChannels,
    clientId: getSecret("twitchClientId").trim(),
    clientSecret: getSecret("twitchSecret").trim(),
  };
}

/** «стримит ли X»: Twitch-логин или YouTube-канал (UC…/@handle). */
async function checkOne(ctx: SkillContext, c: NonNullable<ReturnType<typeof cfg>>, name: string): Promise<StreamItem[]> {
  const isYt = name.startsWith("UC") || name.startsWith("@");
  if (isYt) {
    return await invoke<StreamItem[]>("youtube_live", { channels: [name] });
  }
  if (!c.clientId || !c.clientSecret) {
    ctx.reply(L("Для Twitch нужны Client-ID и Secret — укажите их в ⚙ (раздел «Стримы»).", "Twitch needs Client-ID and Secret — set them in ⚙ (the «Streams» section)."), "error");
    return [];
  }
  return await invoke<StreamItem[]>("twitch_streams", {
    clientId: c.clientId, clientSecret: c.clientSecret, logins: [name],
  });
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "streams",
  get name() { return L("Кто стримит (Twitch/YouTube)", "Who is streaming (Twitch/YouTube)"); },
  get desc() {
    return L(
      "«кто стримит?», «стримит ли papich» — статус отслеживаемых каналов: голосом — названия каналов с паузами, в чате — детали; каналы задаются в ⚙",
      "«who is streaming?», «is papich live» — status of tracked channels: spoken answer is channel names with pauses, details in chat; channels are set in ⚙",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();

    // «кто стримит/в эфире» (+ необязательное «на твиче/ютубе» — фильтр платформы)
    let m = t.match(/^(?:кто\s+(?:сейчас\s+)?(?:стримит|стримует|в\s+эфире)|кто-?нибудь\s+стримит|что\s+стримят)(?:\s+(?:на\s+)?(твиче|твич|ютубе|ютуб|youtube|twitch))?$/);
    if (m) {
      return { kind: "streamsWho", params: { site: platformName(m[1]) }, reply: L("Проверяю эфиры", "Checking the streams") };
    }
    // en: who is streaming / who's live (now) [+ on twitch/youtube]
    m = t.match(/^who(?:'s| is)(?: now)? (?:streaming|live)(?: (?:on )?(twitch|youtube))?$/);
    if (m) {
      return { kind: "streamsWho", params: { site: m[1]?.toLowerCase() ?? "" }, reply: L("Проверяю эфиры", "Checking the streams") };
    }
    // «стримит ли X», «X в эфире?», «is X live»
    m = t.match(/^(?:стримит\s+ли|смотрю\s+ли|в\s+эфире\s+ли)\s+(.+)$/);
    if (!m) m = t.match(/^(.+?)\s+(?:стримит|в\s+эфире)(?:\s+сейчас)?$/);
    if (!m) m = t.match(/^is\s+(.+?)\s+(?:live|streaming)(?:\s+now)?$/);
    if (m) {
      const name = m[1].replace(/^(?:на\s+)?(?:канал[а-яё]*\s+)/, "").trim();
      if (name) {
        return { kind: "streamsCheck", params: { name }, reply: L(`Проверяю «${name}»`, `Checking «${name}»`) };
      }
    }
    return null;
  },

  tools: [
    {
      sig: "streamsWho {site?}",
      get desc() {
        return L(
          "кто из отслеживаемых каналов сейчас в эфире (Twitch/YouTube, каналы из ⚙). site — «twitch»/«youtube» (не указано — все)",
          "which tracked channels are live right now (Twitch/YouTube, channels from ⚙). site — «twitch»/«youtube» (omitted — all)",
        );
      },
    },
    {
      sig: "streamsCheck {name}",
      get desc() {
        return L(
          "стримит ли конкретный канал: name — Twitch-логин или YouTube-канал (UC…/@handle)",
          "whether a specific channel is live: name — Twitch login or YouTube channel (UC…/@handle)",
        );
      },
    },
  ],
  kinds: ["streamsWho", "streamsCheck"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    const c = cfg(ctx);
    if (!c) return true;

    if (intent.kind === "streamsCheck") {
      const name = String(intent.params.name ?? "").trim();
      if (!name) return false;
      ctx.typing(true);
      try {
        const items = await checkOne(ctx, c, name);
        if (!items.length) {
          ctx.reply(L(`«${name}» сейчас не в эфире.`, `«${name}» is not live right now.`), "ok", L("Не в эфире", "Not live"));
          return true;
        }
        ctx.reply("", "ok", spokenOne(items[0]));
        ctx.addMsg("artus", items.map(streamLine).join("\n"), "ok");
      } catch (e) {
        ctx.logChat("artus", L(`Стримы: не удалось (${e})`, `Streams: failed (${e})`), false, "streams:check");
        ctx.reply(String(e), "error");
      } finally {
        ctx.typing(false);
      }
      return true;
    }

    // streamsWho: с кэшем 90 с (в случае «все платформы»)
    const site = String(intent.params.site ?? "");
    ctx.typing(true);
    try {
      if (cache && Date.now() - cache.at < CACHE_TTL && !site) {
        report(ctx, cache.items);
        return true;
      }
      const jobs: Promise<StreamItem[]>[] = [];
      // Client-ID/Secret НЕ обязательны: без них бэкенд идёт через публичный
      // GQL Twitch; с ними — через официальный Helix API
      const tw = c.twitchLogins.length
        ? invoke<StreamItem[]>("twitch_streams", {
            clientId: c.clientId, clientSecret: c.clientSecret, logins: c.twitchLogins,
          })
        : Promise.resolve([]);
      if (site !== "youtube") jobs.push(tw);
      if (site !== "twitch" && c.ytChannels.length) {
        jobs.push(invoke<StreamItem[]>("youtube_live", { channels: c.ytChannels }));
      }
      const settled = await Promise.allSettled(jobs);
      const items: StreamItem[] = [];
      const errs: string[] = [];
      for (const r of settled) {
        if (r.status === "fulfilled" && Array.isArray(r.value)) items.push(...r.value);
        else if (r.status === "rejected") errs.push(String(r.reason));
      }
      if (!items.length && errs.length) {
        // все источники упали — честная ошибка
        throw new Error(errs[0]);
      }
      // в общий кэш пишем только полный опрос: частичный (twitch-only)
      // результат на 90 с затирал бы youtube-каналы из полного ответа
      if (!site) cache = { at: Date.now(), items };
      report(ctx, items);
    } catch (e) {
      ctx.logChat("artus", L(`Стримы: не удалось (${e})`, `Streams: failed (${e})`), false, "streams:who");
      ctx.reply(String(e), "error");
    } finally {
      ctx.typing(false);
    }
    return true;
  },
};

function platformName(word?: string): string {
  if (!word) return "";
  const w = word.toLowerCase();
  if (w.startsWith("твич") || w === "twitch") return "twitch";
  if (w.startsWith("ютуб") || w === "youtube") return "youtube";
  return "";
}

function streamLine(s: StreamItem): string {
  if (s.platform === "twitch") {
    const game = s.game ? ` — ${s.game}` : "";
    return `🟣 ${s.channel}${game}: ${s.title} (${s.viewers} ${L("смотрят", "watching")})`;
  }
  return `🔴 YouTube ${s.channel}: ${s.title || L("в эфире", "live")}`;
}

function spokenOne(s: StreamItem): string {
  if (s.platform === "twitch") {
    return L(
      `В эфире ${s.channel}${s.game ? `, игра — ${s.game}` : ""}, ${s.viewers} смотрят.`,
      `${s.channel} is live${s.game ? `, playing ${s.game}` : ""}, ${s.viewers} watching.`,
    );
  }
  return L(`В эфире на YouTube: ${s.title || s.channel}.`, `Live on YouTube: ${s.title || s.channel}.`);
}

// Латиница → кириллица для ОЗВУЧКИ: чистая латиница уходит в Piper-EN
// (быстрый английский голос без внятных пауз — кейс 2026-11-10), а Silero-ru
// латинские ники читает плохо. Практическая транскрипция по правилам
// англо-русской передачи (ru.wikipedia.org «Англо-русская практическая
// транскрипция», по Ермоловичу): магическое e (time → тайм, game → гейм),
// диграфы гласных (ea → и, ou → ау, oo → у), r-сочетания (er → ер),
// немая конечная e, c перед e/i/y → с. Приблизительно: разборчивость важнее
// точности; в чате имена остаются как есть.
const MAGIC_E: [RegExp, string][] = [
  [/i([bcdfgklmnprstvz])e(?![a-z])/g, "ай"], // time → тайм, like → лайк
  [/a([bcdfgklmnprstvz])e(?![a-z])/g, "ей"], // game → гейм, name → нейм
  [/o([bcdfgklmnprstvz])e(?![a-z])/g, "оу"], // home → хоум
  [/u([bcdfgklmnprstvz])e(?![a-z])/g, "ью"], // cube → кьюб
  [/e([bcdfgklmnprstvz])e(?![a-z])/g, "и"], // pete → пит
];

// Порядок важен: длинные сочетания раньше коротких. Значения — базовые;
// EI_AY (ai/ay/ei/ey/eigh) после согласных читается «ей», в начале слова
// и после гласных — «эй» (правило практической транскрипции).
const EI_AY = new Set(["eigh", "ai", "ay", "ei", "ey"]);
const LAT_PATTERNS: [string, string][] = [
  ["tion", "шен"],
  ["eigh", "эй"], ["igh", "ай"],
  ["air", "эр"], ["ear", "ир"], ["eer", "ир"], ["our", "ор"],
  ["ai", "эй"], ["ay", "эй"], ["ei", "эй"], ["ey", "эй"],
  ["oi", "ой"], ["oy", "ой"],
  ["ou", "ау"], ["ow", "ау"], ["au", "оу"], ["aw", "оу"],
  ["oa", "оу"], ["oo", "у"], ["ee", "и"], ["ea", "и"], ["ie", "и"],
  ["eu", "ю"], ["ew", "ью"],
  ["ar", "ар"], ["er", "ер"], ["ir", "ер"], ["ur", "ер"], ["yr", "ер"], ["or", "ор"],
  ["sh", "ш"], ["ch", "ч"], ["th", "т"], ["ph", "ф"], ["ck", "к"],
  ["ng", "нг"], ["nk", "нк"], ["gh", "г"], ["wh", "в"], ["qu", "кв"],
];
// r-сочетание перед гласной не читается как /ɜː/: spirit → спирит, а не «сперит»
const R_COMBOS = new Set(["ar", "er", "ir", "ur", "yr", "or", "air", "ear", "eer", "our"]);
const LAT_SINGLE: Record<string, string> = {
  a: "а", b: "б", d: "д", e: "е", f: "ф", g: "г", h: "х", i: "и",
  k: "к", l: "л", m: "м", n: "н", o: "о", p: "п", q: "к", r: "р",
  s: "с", t: "т", u: "у", v: "в", w: "в", z: "з",
};

/** c → с перед e/i/y (ice → айс), иначе к; j → дж, x → кс; y — позиционная. */
export function translitForSpeech(name: string): string {
  // «@» в начале ника («@handle») не озвучивается: Silero прочтёт «собака»
  const clean = name.replace(/^@+/, "");
  if (!/[a-z]/i.test(clean)) return clean;
  const low = clean.toLowerCase();
  // магическое e и немая конечная e — по каждому слову (пробел/дефис режут слово)
  const prepped = low
    .split(/([\s\-_0-9]+)/)
    .map((word) => {
      if (!/[a-z]/.test(word)) return word;
      // c перед съедаемым e звучит /s/ (ice → айс, а не «айк»)
      const magic = MAGIC_E.reduce(
        (w, [re, ru]) => w.replace(re, (_m, c: string) => ru + (c === "c" ? "s" : c)),
        word,
      );
      return magic.replace(/([bcdfgklmnprstvz])e$/, "$1"); // table → табл
    })
    .join("");
  let out = "";
  let i = 0;
  while (i < prepped.length) {
    let hit = false;
    for (const [pat, ru] of LAT_PATTERNS) {
      if (prepped.startsWith(pat, i)) {
        // r-сочетание перед гласной распадается: ir → и+р
        if (R_COMBOS.has(pat) && /[aeiou]/.test(prepped[i + pat.length] ?? "")) break;
        // ai/ay/ei/ey: после согласной — «ей», иначе «эй» (game → гейм)
        out += EI_AY.has(pat) && i > 0 && /[a-z]/.test(prepped[i - 1]!) && !/[aeiou]/.test(prepped[i - 1]!) ? "ей" : ru;
        i += pat.length;
        hit = true;
        break;
      }
    }
    if (hit) continue;
    const ch = prepped[i]!;
    if (ch === "c") out += /[eiy]/.test(prepped[i + 1] ?? "") ? "с" : "к";
    else if (ch === "j") out += "дж";
    else if (ch === "x") out += "кс";
    else if (ch === "y") out += i === 0 ? "й" : "и";
    else out += LAT_SINGLE[ch] ?? ch;
    i++;
  }
  return out.charAt(0).toUpperCase() + out.slice(1);
}

function report(ctx: SkillContext, items: StreamItem[]): void {
  if (!items.length) {
    ctx.reply(L("Из отслеживаемых сейчас никто не стримит.", "None of the tracked channels are live right now."), "ok", L("Сейчас никто не стримит", "Nobody is streaming right now"));
    return;
  }
  const chat = L(`Сейчас в эфире (${items.length}):\n`, `Live now (${items.length}):\n`) + items.map(streamLine).join("\n");
  // голосом — только названия каналов; многоточие после каждого даёт
  // техническую паузу, а кириллица уводит синтез в Silero-ru с нормальным
  // темпом (ru-локаль; для en-ответа латиница остаётся как есть).
  // ВАЖНО: answerLang по умолчанию "" — пустая строка значит «русский»,
  // иначе транслитерация молча отключалась (кейс 2026-11-10, 1.2.6)
  const ru = !isNonRu(String(ctx.settings.answerLang ?? ""));
  const spoken = items.map((s) => `${ru ? translitForSpeech(s.channel) : s.channel}…`).join(" ");
  ctx.addMsg("artus", chat, "ok");
  ctx.reply("", "ok", spoken);
}

registerSkill(skill);
