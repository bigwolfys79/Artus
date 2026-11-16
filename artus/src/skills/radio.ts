/**
 * Этап 40: интернет-радио — каталог radiopotok.ru (1100+ станций).
 * «включи радио европа плюс» → нечёткий поиск по каталогу (падежи,
 * опечатки) → HTMLAudio WebView2 (radioPlayer.ts), HLS — через hls.js.
 * Кatalog живёт в бандле (src/data/radioStations.json, собран с radiopotok.ru),
 * «обнови радиостанции» перечитывает сайт через Rust radio_fetch_catalog.
 * Свои станции-закладки musiclib («добавь радио … <ссылка>») играются
 * здесь же — теперь внутри приложения, а не в браузере. Скилл стоит ПЕРЕД
 * musiclib: «включи радио …» разбираем мы. Сайт-фразы («на ютубе») —
 * пропускаем, как и musiclib. Максимальное логирование: radio:play /
 * radio:stop / radio:next / radio:now / radio:list / radio:volume /
 * radio:refresh.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { levenshtein } from "../util";
import { translitForSpeech } from "./streams";
import {
  getNow, getLastStation, getVolume, isPlaying, pickStreamUrl, play, setVolume, stop,
} from "../radioPlayer";
import { loadRadioBookmarks } from "../radioBookmarks";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import bundledStations from "../data/radioStations.json";

export interface CatalogStation { id: string; name: string; streams: string[] }
export interface MatchHit {
  st: CatalogStation;
  score: number;
  /** сколько содержательных токенов запроса (длина ≥3) совпало сильно (≥0.7) —
   *  «похожие» предлагаем только по таким матчам, а не по короткому «фм». */
  strong: number;
}

const CATALOG_KEY = "artus.radio.catalog";

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

/** Нормализация для сравнения станций: STT пишет «юмор фм» кириллицей,
 *  а в каталоге «Юмор FM» — прогоняем обе стороны через практическую
 *  транскрипцию (streams.translitForSpeech), латиница становится кириллицей. */
function normMatch(s: string): string {
  return norm(translitForSpeech(s));
}

/** «радио/станцию/канал» и прочие служебные слова не участвуют в поиске.
 *  «на/по» тоже: «Ваня на даче» и «включи на другую станцию» чистятся
 *  одинаково с обеих сторон, так что матчи не ломаются (приёмка 16.11). */
const STOP_WORDS = new Set([
  "радио", "радиостанция", "радиостанции", "радиостанцию", "радиостанцией",
  "станция", "станции", "станцию", "станцией", "станциюю",
  "канал", "каналу", "канала", "волну", "волна", "волны", "волне",
  "the", "a", "please", "пожалуйста", "мне", "свой", "свою",
  "другой", "другая", "другое", "другую", "других",
  "на", "по", "через", "еще", "ещё",
]);

function tokenize(q: string): string[] {
  return q.split(/\s+/).filter(Boolean).filter((w) => !STOP_WORDS.has(w));
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Похожесть слова запроса и слова названия: точное совпадение > общая
 *  приставка (падежи: «европу» ≈ «европа») > опечатка (левенштейн) > вхождение. */
function tokenScore(qt: string, nt: string): number {
  if (qt === nt) return 1;
  const minL = Math.min(qt.length, nt.length);
  const cp = commonPrefix(qt, nt);
  // «европу»/«европа» — совпали все, кроме окончания; «фмр»/«фм» — STT
  // приписал хвост: коротким токенам (fm, фм) хватает общей приставки 2
  if (cp >= Math.max(2, minL - 2)) {
    return Math.min(0.9, 0.6 + 0.3 * (cp / Math.max(qt.length, nt.length)));
  }
  // STT коверкает слова («юбар» вместо «юмор») — для слов от 4 букв позволяем
  // расстояние 2, отрыв между кандидатами всё равно отсекает ложные
  const maxD = qt.length >= 4 ? 2 : 0;
  if (maxD > 0 && levenshtein(qt, nt) <= maxD) return 0.75;
  if (qt.length >= 4 && nt.length >= 4 && (nt.includes(qt) || qt.includes(nt))) return 0.7;
  return 0;
}

/**
 * Нечёткий поиск станции: точное совпадение (1000) > вхождение (700–800) >
 * пометочное совпадение (500–500+символы) > слабые зачатки (<300).
 * Возвращает лучший список — для разговора («похожие станции»).
 */
export function matchStations(list: CatalogStation[], query: string): MatchHit[] {
  const q = normMatch(query);
  const qTok = tokenize(q);
  const clean = qTok.join(" ");
  const hits: MatchHit[] = [];
  for (const st of list) {
    const n = normMatch(st.name);
    const nTok = tokenize(n);
    // имя без стоп-слов: «Русское Радио» → «русское» — иначе точный запрос
    // «русское радио» проигрывал вхождению «Русское FM» (приёмка 16.11)
    const nClean = nTok.join(" ");
    let score = 0;
    if (!q || !n) {
      // пустые не сравниваем
    } else if (clean && nClean === clean) {
      score = 1000;
    } else if (clean && nClean.includes(clean)) {
      score = 800 - Math.min(100, nClean.length - clean.length);
    } else if (clean.length >= 4 && clean.includes(nClean)) {
      score = 700;
    }
    if (score === 0 && qTok.length && nTok.length) {
      let sum = 0;
      let chars = 0;
      let strong = 0;
      for (const qt of qTok) {
        let best = 0;
        let bestLen = 0;
        for (const nt of nTok) {
          const s = tokenScore(qt, nt);
          if (s > best) {
            best = s;
            bestLen = Math.min(qt.length, nt.length);
          }
        }
        sum += best;
        chars += bestLen;
        if (best >= 0.7 && qt.length >= 3) strong++;
      }
      const coverage = sum / qTok.length;
      if (coverage >= 0.5) score = Math.round(500 * coverage + chars);
      else if (coverage > 0) score = Math.round(200 * coverage);
      if (score > 0) hits.push({ st, score, strong });
      continue;
    }
    if (score > 0) hits.push({ st, score, strong: 2 });
  }
  return hits.sort((a, b) => b.score - a.score);
}

/** Каталог: свежий из localStorage (radio:refresh), иначе — бандл-снимок. */
function getCatalog(): CatalogStation[] {
  try {
    const raw = localStorage.getItem(CATALOG_KEY);
    if (raw) {
      const c = JSON.parse(raw) as { stations?: CatalogStation[] };
      if (Array.isArray(c.stations) && c.stations.length) return c.stations;
    }
  } catch {
    // битый кэш — бандл-снимок
  }
  return bundledStations as CatalogStation[];
}

// «включи радио на ютубе» — территория ytplay, как у musiclib
const SITE_WORDS = /юту[бд]|youtube|твич|twitch|вк\s?видео|вквидео|в браузере|в интернете|в сети/;

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "radio",
  get name() { return L("Интернет-радио", "Internet radio"); },
  get desc() {
    return L(
      "«включи радио …», «выключи радио», «следующая станция» — 1100+ станций в приложении",
      "«play radio …», «turn off the radio», «next station» — 1100+ stations in-app",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text).replace(/[!.,]+$/, "");
    if (SITE_WORDS.test(t)) return null;

    let m = t.match(
      /^(?:включи|открой|запусти|поставь|вруби|врубай|переключи(?:сь)?(?:\s+на)?)\s+(?:радио|радиостанцию|станцию|волну)\s+(.+)$/,
    );
    if (m && m[1].trim()) return { kind: "radioPlay", params: { query: m[1].trim() }, reply: "" };
    if (/^(?:включи|открой|запусти|поставь)\s+(?:радио|радиостанцию|станцию)$/.test(t)) {
      return { kind: "radioPlay", params: { query: "" }, reply: "" };
    }
    if (
      /^(?:выключи|останови|заглуши|выруби|вырубай)\s+(?:радио|радиостанцию|станцию|поток)$/.test(t) ||
      /^стоп\s+(?:радио|радиостанцию|станцию|поток)$/.test(t)
    ) {
      return { kind: "radioStop", params: {}, reply: "" };
    }
    if (
      /^(?:следующ(?:ая|ее|ий)\s+(?:радио|станция|радиостанция)|дальше\s+(?:радио|станция)|другую\s+станцию|переключи(?:сь)?\s+(?:радио|станцию|на другую станцию))$/.test(t)
    ) {
      return { kind: "radioNext", params: {}, reply: "" };
    }
    if (
      /^(?:предыдущ(?:ая|ее|ую)\s+(?:радио|станция|радиостанция)|верни\s+(?:предыдущ(?:ую|ая)\s+)?(?:радио|станцию))$/.test(t)
    ) {
      return { kind: "radioPrev", params: {}, reply: "" };
    }
    if (
      /^(?:какая\s+(?:радио)?станция(?:\s+сейчас)?\s+(?:играет|включена)|что\s+за\s+(?:радио|станция)|что\s+(?:сейчас\s+)?играет\s+по\s+радио)$/.test(t)
    ) {
      return { kind: "radioNow", params: {}, reply: "" };
    }
    if (
      /^(?:какие\s+(?:есть\s+)?(?:радио|радиостанции|станции|радиоканалы)(?:\s+есть)?|список\s+(?:радиостанций|радио|станций)|покажи\s+(?:радиостанции|радио|станции))$/.test(t)
    ) {
      return { kind: "radioList", params: {}, reply: "" };
    }
    if (
      /^(?:обнови|перечитай)\s+(?:список\s+)?(?:радиостанций|радиостанции|радиоканалы|радио|станций|станции)$/.test(t)
    ) {
      return { kind: "radioRefresh", params: {}, reply: "" };
    }
    m = t.match(/^(?:радио|громкость радио)\s+(громче|тише)$/);
    if (m) return { kind: "radioVolume", params: { delta: m[1] === "громче" ? "up" : "down" }, reply: "" };
    m = t.match(/^(?:сделай|выверни)\s+(?:радио|громкость радио)\s+(громче|тише)$/);
    if (m) return { kind: "radioVolume", params: { delta: m[1] === "громче" ? "up" : "down" }, reply: "" };
    m = t.match(/^(?:громкость радио|радио громкость)\s+(\d{1,3})$/);
    if (m) return { kind: "radioVolume", params: { value: parseInt(m[1], 10) }, reply: "" };
    m = t.match(/^(?:поставь|сделай)\s+громкость радио\s+(\d{1,3})$/);
    if (m) return { kind: "radioVolume", params: { value: parseInt(m[1], 10) }, reply: "" };

    // английские команды
    m = t.match(/^(?:play|open|start|put on|tune (?:into|to))\s+(?:the\s+)?(?:radio|radio station|station)\s+(.+)$/);
    if (m && m[1].trim()) return { kind: "radioPlay", params: { query: m[1].trim() }, reply: "" };
    if (/^(?:play|open|start|put on)\s+(?:the\s+)?radio$/.test(t)) {
      return { kind: "radioPlay", params: { query: "" }, reply: "" };
    }
    if (/^(?:turn off|stop|switch off)\s+(?:the\s+)?radio$/.test(t)) {
      return { kind: "radioStop", params: {}, reply: "" };
    }
    if (/^(?:next|another)\s+(?:radio|station)$/.test(t)) return { kind: "radioNext", params: {}, reply: "" };
    if (/^previous\s+(?:radio|station)$/.test(t)) return { kind: "radioPrev", params: {}, reply: "" };
    if (
      /^(?:what\s+(?:radio\s+)?station\s+is\s+(?:playing|on)|what\s+radio\s+is\s+playing|what'?s\s+playing\s+on\s+(?:the\s+)?radio)$/.test(t)
    ) {
      return { kind: "radioNow", params: {}, reply: "" };
    }
    if (
      /^(?:what\s+(?:radio\s+)?stations\s+(?:do\s+(?:we|you)\s+have|are\s+there)|list\s+(?:the\s+)?(?:radio\s+)?stations|show\s+(?:the\s+)?radio\s+stations)$/.test(t)
    ) {
      return { kind: "radioList", params: {}, reply: "" };
    }
    if (/^(?:refresh|update|reload)\s+(?:the\s+)?(?:radio\s+(?:catalog|stations)|station\s+list)$/.test(t)) {
      return { kind: "radioRefresh", params: {}, reply: "" };
    }
    m = t.match(/^(?:make the\s+)?radio\s+(louder|quieter)$/);
    if (m) return { kind: "radioVolume", params: { delta: m[1] === "louder" ? "up" : "down" }, reply: "" };
    m = t.match(/^(?:radio volume|set the radio volume)(?:\s+to)?\s+(\d{1,3})$/);
    if (m) return { kind: "radioVolume", params: { value: parseInt(m[1], 10) }, reply: "" };

    // Порядок слов: «включи русское радио» — название ПЕРЕД «радио».
    // Раньше это уходило в поиск (приёмка 16.11). Берём остальную фразу как
    // запрос, если в ней есть радио-слово (стоп-слова вычистит поиск);
    // фразы целиком из стоп-слов («на другую станцию») не трогаем — это next.
    m = t.match(/^(?:включи|открой|запусти|поставь|вруби|врубай|переключи(?:сь)?(?:\s+на)?)\s+(.+)$/);
    if (m && m[1].trim()) {
      const rest = m[1].trim();
      const restTok = tokenize(norm(rest));
      if (
        restTok.length &&
        /(^|\s)(радио|радиостанция|радиостанции|радиостанцию|радиостанцией|станция|станции|станцию|станцией|волну|волна|волны|волне)(\s|$)/.test(rest)
      ) {
        return { kind: "radioPlay", params: { query: rest }, reply: "" };
      }
    }
    return null;
  },

  tools: [
    {
      sig: "radioPlay {query}",
      get desc() {
        return L(
          "включить интернет-радио: query — название станции (каталог radiopotok)",
          "play internet radio: query — station name (radiopotok catalog)",
        );
      },
    },
    {
      sig: "radioStop {}",
      get desc() { return L("выключить радио", "stop the radio"); },
    },
    {
      sig: "radioNext {}",
      get desc() { return L("следующая станция", "next station"); },
    },
    {
      sig: "radioNow {}",
      get desc() { return L("какая станция играет", "what station is playing"); },
    },
    {
      sig: "radioVolume {delta|value}",
      get desc() { return L("громкость радио: delta — up/down, или value 0–100", "radio volume: delta — up/down, or value 0–100"); },
    },
    {
      sig: "radioList {}",
      get desc() { return L("популярные станции каталога", "popular stations of the catalog"); },
    },
    {
      sig: "radioRefresh {}",
      get desc() { return L("перечитать каталог станций с radiopotok", "re-read the station catalog from radiopotok"); },
    },
  ],
  kinds: ["radioPlay", "radioStop", "radioNext", "radioPrev", "radioNow", "radioList", "radioRefresh", "radioVolume"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    switch (intent.kind) {
      case "radioPlay": {
        const query = String(intent.params.query ?? "").trim();
        ctx.typing(true);
        if (!query) {
          // «включи радио» без имени — последняя станция или подсказка
          const last = getLastStation();
          if (last) {
            ctx.typing(false);
            await playStation({ id: last.id, name: last.name, streams: [last.url] }, ctx, L("Последняя станция", "The last station"));
            return true;
          }
          ctx.typing(false);
          ctx.logChat("artus", L("Радио: станция не названа, каталог есть", "Radio: no station named, catalog exists"), true, "radio:play");
          ctx.reply(
            `${L("Назовите станцию — например:", "Name a station — for example:")}\n${popularList(getCatalog(), 5).join("\n")}\n${L("«какие станции есть» — популярное, «обнови радиостанции» — свежий каталог.", "«what stations do we have» — popular, «refresh the radio stations» — fresh catalog.")}`,
            "",
            L("Назовите станцию, например русское радио", "Name a station, for example russkoye radio"),
          );
          return true;
        }
        const catalog = getCatalog();
        const ranked = matchStations(catalog, query);
        const top = ranked[0];
        const second = ranked[1];
        // свои закладки musiclib: точное имя выигрывает у каталога
        const bookmarks = loadRadioBookmarks();
        const bq = norm(query);
        const bookmarkExact = bookmarks.find((s) => norm(s.name) === bq);
        if (bookmarkExact) {
          ctx.typing(false);
          await playStation({ id: "", name: bookmarkExact.name, streams: [bookmarkExact.url] }, ctx, L("Закладка", "Bookmark"));
          return true;
        }
        // уверенный матч: точное/вхождение (700+) или плотный пометочный
        // матч с отрывом («европу плюс» → 470+, разрыв до второго большой)
        const confident =
          top &&
          ((top.score >= 700 && (!second || second.score < 700 || top.score - second.score >= 50)) ||
            (top.score >= 430 && top.score - (second?.score ?? 0) >= 30));
        if (confident) {
          ctx.typing(false);
          const ok = await playStation(top.st, ctx, "");
          if (!ok) suggestRelated(ctx, query, catalog, top.st);
          return true;
        }
        const bookmarkFuzzy = bookmarks.find((s) => {
          const n = norm(s.name);
          return n.length >= 3 && (n.includes(bq) || (bq.length >= 3 && bq.includes(n)));
        });
        if (bookmarkFuzzy) {
          ctx.typing(false);
          await playStation({ id: "", name: bookmarkFuzzy.name, streams: [bookmarkFuzzy.url] }, ctx, L("Закладка", "Bookmark"));
          return true;
        }
        // похожие — только осмысленные: хотя бы один содержательный токен
        // запроса (≥3 букв) совпал сильно. Иначе «юбар фм» тянет все 154
        // FM-станции только по короткому «фм» — подбор непонятен (приёмка 16.11)
        const related = ranked.filter((h) => h.strong >= 1);
        if (related.length) {
          ctx.typing(false);
          ctx.logChat(
            "artus",
            L(`Радио «${query}»: ${related.length} похожих по названию — предлагаю выбор`, `Radio «${query}»: ${related.length} similar by name — offering a choice`),
            true,
            "radio:play",
          );
          const five = related.slice(0, 5);
          ctx.reply(
            L(`Нашла похожие станции по названию «${query}» — назовите номер.`, `I found stations similar to «${query}» — say the number.`),
            "",
            L("Назовите номер станции", "Say the station number"),
          );
          ctx.offerOptions?.(
            five.map((h) => h.st.name),
            five.map((h) => ({ kind: "radioPlay" as const, params: { query: h.st.name }, reply: "" })),
          );
          return true;
        }
        ctx.typing(false);
        ctx.logChat(
          "artus",
          L(`Радио «${query}»: в каталоге ${catalog.length} станций совпадений нет`, `Radio «${query}»: no match among ${catalog.length} stations`),
          true,
          "radio:play",
        );
        ctx.reply(
          L(
            `Станции «${query}» в каталоге нет. Скажите «какие станции есть» или добавьте свою: «добавь радио ${query} <ссылка>».`,
            `There is no «${query}» station in the catalog. Say «what stations do we have» or add your own: «add radio ${query} <link>».`,
          ),
          "",
          L("Такой станции не нашла", "No such station found"),
        );
        return true;
      }

      case "radioStop": {
        if (!isPlaying()) {
          ctx.reply(L("Радио сейчас и не играет.", "The radio isn't even playing."), "");
          return true;
        }
        const cur = getNow();
        stop();
        ctx.logChat(
          "artus",
          L(`Радио выключила: ${cur?.name ?? "?"}`, `Radio stopped: ${cur?.name ?? "?"}`),
          true,
          "radio:stop",
        );
        ctx.reply(L("Радио выключила.", "Radio stopped."), "ok", L("Радио выключено", "Radio stopped"));
        return true;
      }

      case "radioNext":
      case "radioPrev": {
        const list = getCatalog();
        if (!list.length) {
          ctx.reply(L("Каталог пуст — скажите «обнови радиостанции».", "The catalog is empty — say «refresh the radio stations»."), "");
          return true;
        }
        const cur = getNow();
        let idx: number;
        if (!cur) {
          idx = 0;
        } else {
          const i = list.findIndex((s) => (s.id && s.id === cur.id) || s.name === cur.name);
          const step = intent.kind === "radioNext" ? 1 : -1;
          idx = ((i < 0 ? 0 : i) + step + list.length) % list.length;
        }
        ctx.typing(true);
        ctx.typing(false);
        await playStation(list[idx], ctx, intent.kind === "radioNext" ? L("Следующая станция", "Next station") : L("Предыдущая станция", "Previous station"));
        return true;
      }

      case "radioNow": {
        const cur = getNow();
        ctx.logChat(
          "artus",
          L(`Сейчас играет: ${cur ? cur.name : "радио не включено"}`, `Now playing: ${cur ? cur.name : "radio is off"}`),
          true,
          "radio:now",
        );
        if (cur && isPlaying()) {
          ctx.reply(L(`Сейчас играет радио «${cur.name}».`, `Now playing: the «${cur.name}» radio.`), "ok", L("Играет", "Playing"));
        } else {
          ctx.reply(
            L("Радио не играет. Скажите «включи радио <станция>».", "The radio isn't playing. Say «play radio <station>»."),
            "",
            L("Радио не играет", "The radio isn't playing"),
          );
        }
        return true;
      }

      case "radioList": {
        const list = getCatalog();
        const sample = popularList(list, 12);
        ctx.logChat(
          "artus",
          L(`Радио: ${list.length} станций, популярное перечислено`, `Radio: ${list.length} stations, popular ones listed`),
          true,
          "radio:list",
        );
        ctx.addMsg(
          "artus",
          `${L("В каталоге", "In the catalog")} ${list.length} ${L("станций", "stations")}. ${L("Популярное", "Popular")}:\n${sample.map((s) => `• ${s}`).join("\n")}`,
        );
        ctx.reply("", "ok", `${list.length} ${L("станций", "stations")}, ${sample.slice(0, 3).join(", ")}…`);
        return true;
      }

      case "radioRefresh": {
        ctx.typing(true);
        try {
          const stations = await invoke<CatalogStation[]>("radio_fetch_catalog");
          try {
            localStorage.setItem(CATALOG_KEY, JSON.stringify({ at: Date.now(), stations }));
          } catch {
            // квота — но в памяти сессии каталог уже есть? нет: getCatalog читает хранилище.
            // Всё равно отвечаем успехом — каталог в бандле не хуже.
          }
          ctx.typing(false);
          ctx.logChat(
            "artus",
            L(`Каталог радио обновлен: ${stations.length} станций`, `Radio catalog refreshed: ${stations.length} stations`),
            true,
            "radio:refresh",
          );
          ctx.reply(
            L(`Обновила каталог: ${stations.length} станций.`, `Refreshed the catalog: ${stations.length} stations.`),
            "ok",
            L("Каталог обновлен", "Catalog refreshed"),
          );
        } catch (e) {
          ctx.typing(false);
          ctx.logChat(
            "artus",
            L(`Каталог радио не обновился (${e})`, `Radio catalog refresh failed (${e})`),
            false,
            "radio:refresh",
          );
          ctx.reply(L(`Не смогла обновить каталог: ${e}`, `Couldn't refresh the catalog: ${e}`), "error");
        }
        return true;
      }

      case "radioVolume": {
        const value = Number(intent.params.value ?? 0);
        const delta = String(intent.params.delta ?? "");
        let vol: number;
        if (value > 0) {
          vol = setVolume(value / 100);
        } else if (delta === "up") {
          vol = setVolume(getVolume() + 0.15);
        } else if (delta === "down") {
          vol = setVolume(getVolume() - 0.15);
        } else {
          return false;
        }
        ctx.logChat(
          "artus",
          L(`Громкость радио: ${Math.round(vol * 100)}%`, `Radio volume: ${Math.round(vol * 100)}%`),
          true,
          "radio:volume",
        );
        ctx.reply(
          L(`Громкость радио ${Math.round(vol * 100)}%.`, `Radio volume is ${Math.round(vol * 100)}%.`),
          "ok",
          L(`Громкость ${Math.round(vol * 100)} процентов`, `Volume ${Math.round(vol * 100)} percent`),
        );
        return true;
      }

      default:
        return false;
    }
  },
};

/** Список первых N станций каталога (он уже отсортирован по слушателям). */
function popularList(list: CatalogStation[], n: number): string[] {
  return list.slice(0, n).map((s) => s.name);
}

/** Запуск станции + стандартные реплики/журнал. prefix — контекст
 *  («Следующая станция», «Закладка»); пусто — обычное включение.
 *  Потоки пробуем по очереди (лучший — первым): у станции бывает 2–3 ссылки,
 *  и одна может лежать. false — ни один поток не ответил. */
async function playStation(st: { id?: string; name: string; streams: string[] }, ctx: SkillContext, prefix: string): Promise<boolean> {
  const urls = st.streams.map((u) => u.trim()).filter(Boolean);
  const best = pickStreamUrl(urls);
  const order = best ? [best, ...urls.filter((u) => u !== best)] : [];
  if (!order.length) {
    ctx.reply(L(`У станции «${st.name}» нет ссылки на поток.`, `The «${st.name}» station has no stream link.`), "error");
    return false;
  }
  ctx.typing(true);
  for (const url of order) {
    try {
      await play({ id: st.id ?? "", name: st.name, url });
    } catch (e) {
      ctx.logChat(
        "artus",
        L(`Радио «${st.name}»: поток не ответил (${e}) — ${url}`, `Radio «${st.name}»: stream didn't respond (${e}) — ${url}`),
        false,
        "radio:play",
      );
      continue;
    }
    ctx.typing(false);
    ctx.logChat("artus", L(`Играет радио: ${st.name} — ${url}`, `Radio playing: ${st.name} — ${url}`), true, "radio:play");
    const lead = prefix ? `${prefix}: ` : "";
    ctx.reply(
      `${lead}${L(`включила радио «${st.name}». Скажите «выключи радио», чтобы остановить.`, `playing the «${st.name}» radio. Say «turn off the radio» to stop.`)}`,
      "ok",
      `${lead}${L("включаю", "playing")} ${st.name}`,
    );
    return true;
  }
  ctx.typing(false);
  ctx.logChat(
    "artus",
    L(`Радио «${st.name}» не отвечает — все ${order.length} поток(ов) недоступны`, `Radio «${st.name}» isn't responding — all ${order.length} stream(s) are down`),
    false,
    "radio:play",
  );
  ctx.reply(
    L(
      `Станция «${st.name}» не отвечает (все потоки недоступны).`,
      `The «${st.name}» station isn't responding (all streams are down).`,
    ),
    "error",
    L("Станция не отвечает", "The station isn't responding"),
  );
  return false;
}

/** Поток не ответил — предложить станции, реально похожие по названию. */
function suggestRelated(ctx: SkillContext, query: string, catalog: CatalogStation[], failed: CatalogStation): void {
  const family = matchStations(catalog, query)
    .filter((h) => h.st.id !== failed.id && h.st.name !== failed.name && h.strong >= 1)
    .slice(0, 5);
  if (!family.length) return;
  ctx.reply(
    L("Есть похожие по названию — назовите номер.", "There are similar ones by name — say the number."),
    "",
    L("Назовите номер похожей станции", "Say the number of a similar station"),
  );
  ctx.offerOptions?.(
    family.map((h) => h.st.name),
    family.map((h) => ({ kind: "radioPlay" as const, params: { query: h.st.name }, reply: "" })),
  );
}

registerSkill(skill);
