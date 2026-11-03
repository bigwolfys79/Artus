/**
 * Этап 21: локальная музыкальная библиотека и радио-закладки.
 * «включи песню Звезда по имени Солнце» → нечёткий матч по индексу
 * (Rust music.rs, кэш в localStorage) → open_path (дефолтный плеер,
 * медиа-клавиши работают) → очередь совпавших листается «следующим треком».
 * Сайт-фразы («на ютубе», «на твиче») сознательно пропускаем — территория
 * brain.ts/ytplay. Радио = голосовые закладки (имя → URL, открывается
 * в браузере/плеере) — потоковые файлы через open_path непредсказуемы.
 * Регистрируется ПЕРЕД ytplay: «следующий трек» уходит сюда, когда играет
 * локальная очередь, и в ytplay — когда был последний YouTube-запрос.
 * Максимальное логирование: music:scan / music:index / music:play /
 * music:next / music:match-fail / radio:play / radio:add.
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface Track { title: string; artist: string; file: string }
interface RadioStation { name: string; url: string }

const RADIO_KEY = "artus.radio";
const CACHE_KEY = "artus.music.index";
const CACHE_TTL = 24 * 3600_000;

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// очередь совпавших треков — «следующий трек» листает её
let queue: Track[] = [];
let queueIdx = -1;

/** Подмена очереди — только для state-тестов (vitest): ветки musicNext. */
export function setQueueForTest(tracks: Track[], idx = -1): void {
  queue = tracks;
  queueIdx = idx;
}

/** Сайт-фразы не перехватываем: «включи музыку НА ЮТУБЕ» — YouTube. */
const SITE_WORDS = /ютуб|youtube|твич|twitch|вк\s?видео|вквидео|в интернете|в сети|в браузере/;

// ── Радио-закладки ──
function loadRadio(): RadioStation[] {
  try {
    return JSON.parse(localStorage.getItem(RADIO_KEY) ?? "[]") as RadioStation[];
  } catch {
    return [];
  }
}

function saveRadio(list: RadioStation[]): void {
  localStorage.setItem(RADIO_KEY, JSON.stringify(list));
}

// ── Индекс: кэш localStorage с TTL, скан через Rust ──
const CACHE_MAX_TRACKS = 5000; // ~0.7 МБ JSON — запас до квоты WebView2

async function rescan(ctx: SkillContext): Promise<Track[]> {
  const dir = ctx.settings.musicDir ?? "";
  const tracks = await invoke<Track[]>("music_scan", { dir });
  // большая фонотека (10–20k треков) не влезает в квоту localStorage —
  // QuotaExceededError валил rescan целиком, и музыка не работала вовсе
  const capped = tracks.length > CACHE_MAX_TRACKS ? tracks.slice(0, CACHE_MAX_TRACKS) : tracks;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), tracks: capped }));
  } catch {
    // кэш не записался (квота) — работаем по свежесосканированному списку
  }
  ctx.logChat(
    "artus",
    L(`Библиотека: просканировано ${tracks.length} треков (${dir || "Музыка Windows"})`, `Library: scanned ${tracks.length} tracks (${dir || "Windows Music"})`),
    true,
    "music:scan",
  );
  return tracks;
}

async function getIndex(ctx: SkillContext): Promise<Track[]> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const c = JSON.parse(raw) as { at: number; tracks: Track[] };
      if (c.tracks?.length && Date.now() - c.at < CACHE_TTL) {
        ctx.logChat("artus", L(`Библиотека из кэша: ${c.tracks.length} треков`, `Library from cache: ${c.tracks.length} tracks`), true, "music:index");
        return c.tracks;
      }
    }
  } catch {
    // битый кэш — сканируем заново
  }
  return rescan(ctx);
}

/** Нечёткий матч: точное вхождение > все слова > часть слов. */
function matchTracks(tracks: Track[], query: string): Track[] {
  const q = norm(query);
  const words = q.split(/\s+/).filter(Boolean);
  const scored: { t: Track; s: number }[] = [];
  for (const t of tracks) {
    const hay = norm(`${t.artist} ${t.title}`);
    if (!hay) continue;
    if (hay.includes(q)) {
      scored.push({ t, s: 100 });
      continue;
    }
    let hits = 0;
    for (const w of words) if (hay.includes(w)) hits++;
    if (words.length > 0 && hits === words.length) scored.push({ t, s: 50 });
    else if (hits > 0) scored.push({ t, s: hits });
  }
  return scored.sort((a, b) => b.s - a.s).map((x) => x.t);
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "musiclib",
  get name() { return L("Локальная музыка и радио", "Local music and radio"); },
  get desc() {
    return L(
      "«включи песню …», «следующий трек» (локальная очередь), «включи радио …»",
      "«play the song …», «next track» (local queue), «play radio …»",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text).replace(/[!.,]+$/, "");
    if (SITE_WORDS.test(t)) return null;

    // «следующий трек» — только если играет локальная очередь (иначе в ytplay)
    if (
      (/^(следующий трек|следующая песня|следующая дорожка|дальше песня|дальше трек)$/.test(t) ||
       /^next (song|track)$/.test(t)) &&
      queue.length > 0 &&
      queueIdx >= 0
    ) {
      return { kind: "musicNext", params: {}, reply: "" };
    }
    let m = t.match(/^(?:включи|запусти|поставь|сыграй)\s+(?:песн[а-яё]+|трек|музыку|композицию|группу|артиста)\s+(.+)$/);
    if (m && m[1].trim()) {
      return { kind: "musicPlay", params: { query: m[1].trim() }, reply: "" };
    }
    if (/^(какая музыка|что в музыкальн[а-яё]+ библиотек[а-яё]+|что есть из музыки|сколько песен|сколько музыки|сколько треков|статус музыки)/.test(t)) {
      return { kind: "musicStatus", params: {}, reply: "" };
    }
    if (/^(обнови|пересканируй)\s+(музыкальную\s+)?(библиотеку|коллекцию)/.test(t)) {
      return { kind: "musicRescan", params: {}, reply: "" };
    }
    m = t.match(/^(?:включи|открой)\s+радио\s+(.+)$/);
    if (m && m[1].trim()) {
      return { kind: "radioPlay", params: { name: m[1].trim() }, reply: "" };
    }
    m = t.match(/^добавь радио\s+(.+?)\s*(?:—|–|-|:)?\s*(https?:\/\/\S+)$/);
    if (m) {
      return { kind: "radioAdd", params: { name: m[1].trim(), url: m[2].trim() }, reply: "" };
    }
    // английские команды (этап 33)
    m = t.match(/^(?:play|put on) (?:the )?(?:song|track|tune) (.+)$/);
    if (m && m[1].trim()) return { kind: "musicPlay", params: { query: m[1].trim() }, reply: "" };
    if (/^(what (music|songs) (do i have|are there)|what'?s in my (music )?library|how many (songs|tracks))/.test(t)) {
      return { kind: "musicStatus", params: {}, reply: "" };
    }
    if (/^(rescan|update|refresh) (the |my )?(music )?library$/.test(t)) {
      return { kind: "musicRescan", params: {}, reply: "" };
    }
    m = t.match(/^(?:play|open|tune (?:into|to)) radio (.+)$/);
    if (m && m[1].trim()) return { kind: "radioPlay", params: { name: m[1].trim() }, reply: "" };
    m = t.match(/^add radio (.+?)\s*(?:—|–|-|:)?\s*(https?:\/\/\S+)$/);
    if (m) return { kind: "radioAdd", params: { name: m[1].trim(), url: m[2].trim() }, reply: "" };
    return null;
  },

  tools: [
    {
      sig: "musicPlay {query}",
      get desc() {
        return L(
          "включить песню/артиста из локальной библиотеки (дефолтный плеер): query — название или артист",
          "play a song/artist from the local library (default player): query — title or artist",
        );
      },
    },
    {
      sig: "musicStatus {}",
      get desc() { return L("что в локальной музыкальной библиотеке", "what's in the local music library"); },
    },
    {
      sig: "musicRescan {}",
      get desc() { return L("пересканировать музыкальную библиотеку", "rescan the music library"); },
    },
    {
      sig: "radioPlay {name}",
      get desc() { return L("открыть сохранённую радио-станцию по имени", "open a saved radio station by name"); },
    },
    {
      sig: "radioAdd {name, url}",
      get desc() { return L("сохранить радио-станцию: name — имя, url — ссылка", "save a radio station: name — name, url — link"); },
    },
  ],
  kinds: ["musicPlay", "musicNext", "musicStatus", "musicRescan", "radioPlay", "radioAdd"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "musicPlay": {
        const query = String(intent.params.query ?? "").trim();
        if (!query) return false;
        ctx.typing(true);
        let tracks: Track[];
        try {
          tracks = await getIndex(ctx);
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Библиотека: скан не удался (${e})`, `Library: scan failed (${e})`), false, "music:scan");
          ctx.reply(L(`Не смог просканировать библиотеку: ${e}`, `Couldn't scan the library: ${e}`), "error");
          return true;
        }
        if (!tracks.length) {
          ctx.typing(false);
          ctx.reply(L("В библиотеке нет ни одного аудиофайла. Проверьте папку музыки в ⚙.", "There are no audio files in the library. Check the music folder in ⚙."), "");
          return true;
        }
        const hits = matchTracks(tracks, query);
        if (!hits.length) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Матч не найден: «${query}» (в библиотеке ${tracks.length} треков)`, `No match: «${query}» (${tracks.length} tracks in the library)`), true, "music:match-fail");
          ctx.reply(L(`В библиотеке не нашла «${query}». Попробуйте «включи ${query} на ютубе».`, `I couldn't find «${query}» in the library. Try «play ${query} on YouTube».`), "");
          return true;
        }
        queue = hits.slice(0, 20);
        queueIdx = 0;
        const top = queue[0];
        try {
          await invoke("open_path", { path: top.file });
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Запуск трека не удался (${e}): ${top.file}`, `Track launch failed (${e}): ${top.file}`), false, "music:play");
          ctx.reply(L(`Не смог открыть файл: ${e}`, `Couldn't open the file: ${e}`), "error");
          return true;
        }
        ctx.typing(false);
        ctx.logChat(
          "artus",
          L(`Играет: «${top.artist} - ${top.title}» (совпадений ${hits.length}) — ${top.file}`, `Now playing: «${top.artist} - ${top.title}» (${hits.length} matches) — ${top.file}`),
          true,
          "music:play",
        );
        ctx.reply(
          `${L("Включаю", "Playing")}: «${top.title}» — ${top.artist}.${queue.length > 1 ? L(" «Следующий трек» переключит.", " Say «next track» to skip.") : ""}`,
          "ok",
          `${L("Включаю", "Playing")} ${top.title}`,
        );
        return true;
      }

      case "musicNext": {
        if (queueIdx + 1 >= queue.length) {
          ctx.logChat("artus", L("Локальная очередь иссякла", "The local queue ran out"), true, "music:next");
          ctx.reply(L("Это был последний из найденных треков.", "That was the last matching track."), "");
          return true;
        }
        queueIdx += 1;
        const t = queue[queueIdx];
        try {
          await invoke("open_path", { path: t.file });
        } catch (e) {
          ctx.logChat("artus", L(`Следующий трек не открылся (${e}): ${t.file}`, `Next track failed to open (${e}): ${t.file}`), false, "music:next");
          ctx.reply(`${L("Не смог открыть", "Could not open")}: ${e}`, "error");
          return true;
        }
        ctx.logChat("artus", L(`Следующий: «${t.artist} - ${t.title}» (${queueIdx + 1}/${queue.length})`, `Next: «${t.artist} - ${t.title}» (${queueIdx + 1}/${queue.length})`), true, "music:next");
        ctx.reply(`${L("Следующий", "Next")}: «${t.title}» — ${t.artist}.`, "ok", L("Включаю следующий", "Playing the next one"));
        return true;
      }

      case "musicStatus": {
        ctx.typing(true);
        let tracks: Track[];
        try {
          tracks = await getIndex(ctx);
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Библиотека: скан не удался (${e})`, `Library: scan failed (${e})`), false, "music:scan");
          ctx.reply(L(`Не смог просканировать библиотеку: ${e}`, `Couldn't scan the library: ${e}`), "error");
          return true;
        }
        ctx.typing(false);
        const artists = [...new Set(tracks.map((t) => t.artist).filter(Boolean))];
        const sample = tracks.slice(0, 5).map((t) => `• ${t.artist} — ${t.title}`).join("\n");
        ctx.logChat("artus", L(`Библиотека: ${tracks.length} треков, артистов ${artists.length}`, `Library: ${tracks.length} tracks, ${artists.length} artists`), true, "music:index");
        ctx.addMsg("artus", `${L("В библиотеке", "In the library")} ${tracks.length} ${L("треков", "tracks")}, ${L("артистов", "artists")}: ${artists.length}.\n${L("Примеры", "Examples")}:\n${sample}`);
        ctx.reply("", "ok", `${tracks.length} ${L("треков в библиотеке", "tracks in the library")}`);
        return true;
      }

      case "musicRescan": {
        ctx.typing(true);
        try {
          const tracks = await rescan(ctx);
          ctx.typing(false);
          ctx.reply(`${L("Пересканировала", "Rescanned")}: ${tracks.length} ${L("треков", "tracks")}.`, "ok", L("Библиотека обновлена", "Library updated"));
        } catch (e) {
          ctx.typing(false);
          ctx.logChat("artus", L(`Библиотека: скан не удался (${e})`, `Library: scan failed (${e})`), false, "music:scan");
          ctx.reply(`${L("Не смогла пересканировать", "Could not rescan")}: ${e}`, "error");
        }
        return true;
      }

      case "radioPlay": {
        const name = norm(String(intent.params.name ?? ""));
        if (!name) return false;
        const list = loadRadio();
        const st = list.find((s) => norm(s.name).includes(name)) ?? list.find((s) => name.includes(norm(s.name)));
        if (!st) {
          ctx.logChat("artus", L(`Радио «${name}» не найдено (станций ${list.length})`, `Radio «${name}» not found (${list.length} stations)`), true, "radio:play");
          ctx.reply(
            list.length
              ? L(`Станции «${name}» нет. Есть: ${list.map((s) => s.name).join(", ")}.`, `There is no «${name}» station. Available: ${list.map((s) => s.name).join(", ")}.`)
              : L("Радио-станций пока нет. Скажите «добавь радио <имя> <ссылка>».", "No radio stations yet. Say «add radio <name> <link>»."),
            "",
          );
          return true;
        }
        await openUrl(st.url).catch(() => {});
        ctx.logChat("artus", L(`Радио «${st.name}»: ${st.url}`, `Radio «${st.name}»: ${st.url}`), true, "radio:play");
        ctx.reply(L(`Открываю радио «${st.name}».`, `Opening the radio «${st.name}».`), "ok", L("Открываю радио", "Opening the radio"));
        return true;
      }

      case "radioAdd": {
        const name = String(intent.params.name ?? "").trim();
        const url = String(intent.params.url ?? "").trim();
        if (!name || !url) return false;
        const list = loadRadio().filter((s) => norm(s.name) !== norm(name));
        list.push({ name, url });
        saveRadio(list);
        ctx.logChat("artus", L(`Радио добавлено: ${name} — ${url}`, `Radio added: ${name} — ${url}`), true, "radio:add");
        ctx.reply(
          L(`Станцию «${name}» сохранила. Скажите «включи радио ${name}».`, `Saved the «${name}» station. Say «play radio ${name}».`),
          "ok",
          L("Станцию сохранила", "Station saved"),
        );
        return true;
      }

      default:
        return false;
    }
  },
};

registerSkill(skill);
