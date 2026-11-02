/**
 * Ответы из интернета голосом: «найди, с каким счётом сыграл Спартак вчера».
 * Поиск DuckDuckGo (Rust: web_answer, БЕЗ открытия сайта) → снипеты →
 * пересказ локальной моделью → ответ текстом и голосом.
 * Если поиск пуст — откат к старому поведению: открыть поиск в браузере.
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Intent } from "../brain";
import { setState, getState } from "../core";
import { L, getLang } from "../i18n";
import { numToRu, plural } from "../ru-speech";
import { speak } from "../tts";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import { summarize } from "./browser";

const QUESTION_RE =
  /найди\s+в\s+интернете|поищи\s+в\s+интернете|узнай\s+в\s+интернете|с\s+каким\s+сч(е|ё)том|какой\s+сч(е|ё)т\s+(матча|был)|кто\s+выиграл|результат\s+матча|как\s+сыграл|сч(е|ё)т\s+игры/;

// ── Курсы валют: распознавание валюты по корню слова + геолокация ──

const CURRENCY_STEMS: [RegExp, string, [string, string, string]][] = [
  [/доллар/, "USD", ["доллар", "доллара", "долларов"]],
  [/евро/, "EUR", ["евро", "евро", "евро"]],
  [/юан/, "CNY", ["юань", "юаня", "юаней"]],
  [/фунт/, "GBP", ["фунт", "фунта", "фунтов"]],
  [/гривн/, "UAH", ["гривна", "гривны", "гривен"]],
  [/тенге/, "KZT", ["тенге", "тенге", "тенге"]],
  [/белорусск/, "BYN", ["белорусский рубль", "белорусских рубля", "белорусских рублей"]],
  [/лари/, "GEL", ["лари", "лари", "лари"]],
  [/манат/, "AZN", ["манат", "маната", "манатов"]],
  [/злот/, "PLN", ["злотый", "злотых", "злотых"]],
  [/динар/, "RSD", ["динар", "динара", "динаров"]],
  [/лей(?![а-яё])|лея/, "MDL", ["лей", "лея", "леев"]],
  [/драм/, "AMD", ["драм", "драма", "драмов"]],
  [/лир/, "TRY", ["лира", "лиры", "лир"]],
  [/(^|\s)сом/, "KGS", ["сом", "сома", "сомов"]],
  [/(^|\s)сум/, "UZS", ["сум", "сума", "сумов"]],
  [/рубл/, "RUB", ["рубль", "рубля", "рублей"]],
];

/** Коды валют, найденные во фразе по корням («доллара к тенге» → [USD, KZT]). */
function findCurrencyStems(t: string): string[] {
  const found: string[] = [];
  for (const [re, code] of CURRENCY_STEMS) {
    if (re.test(t)) found.push(code);
  }
  return found;
}

/** Локальная валюта пользователя: кэш 24 ч, иначе геолокация по IP. */
async function localCurrency(): Promise<string> {
  try {
    const raw = localStorage.getItem("artus.geo");
    if (raw) {
      const g = JSON.parse(raw) as { currency: string; at: number };
      if (g.currency && Date.now() - g.at < 86400000) return g.currency;
    }
  } catch {
    // нет кэша — идём в геолокацию
  }
  const geo = await invoke<string>("geo_ip");
  const [, currency] = geo.split("|");
  try {
    localStorage.setItem("artus.geo", JSON.stringify({ currency, at: Date.now() }));
  } catch {
    // localStorage недоступен — просто не кэшируем
  }
  return currency;
}

/** Число словами 0–999 999 (тысячи/сотни): 512 → «пятьсот двенадцать». */
function numWordsRu(n: number): string {
  const v = Math.round(n);
  if (v <= 100) return numToRu(v);
  const th = Math.floor(v / 1000);
  const rest = v % 1000;
  let out = "";
  if (th) {
    const tail = th % 100;
    out +=
      th === 1 ? "одна тысяча"
      : th === 2 ? "две тысячи"
      : tail >= 3 && tail <= 4 ? `${numToRu(th)} тысячи`
      : tail >= 11 && tail <= 14 ? `${numToRu(th)} тысяч`
      : `${numToRu(th)} тысяч`;
  }
  if (rest) {
    const h = Math.floor(rest / 100);
    const u = rest % 100;
    const H = ["", "сто", "двести", "триста", "четыреста", "пятьсот",
      "шестьсот", "семьсот", "восемьсот", "девятьсот"];
    if (h) out += ` ${H[h]}`;
    if (u) out += ` ${numToRu(u)}`;
  }
  return out.trim();
}

const MONTHS_GEN = [
  "января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря",
];

/** Дата → «30 октября 2026» (год опускаем для текущего года). */
function formatDate(d: Date): string {
  const day = d.getDate();
  const month = MONTHS_GEN[d.getMonth()];
  const year = d.getFullYear();
  return year === new Date().getFullYear() ? `${day} ${month}` : `${day} ${month} ${year}`;
}

/**
 * Относительные даты → конкретные: поисковик не знает, что такое «вчера»,
 * а модель путает их с датами на страницах. «30 октября» в запросе
 * резко повышает качество выдачи.
 */
function resolveRelativeDates(query: string): string {
  const now = new Date();
  const shift = (days: number): string => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    return formatDate(d);
  };
  const map: [RegExp, string][] = [
    [/(позавчера)/gi, shift(-2)],
    [/(послезавтра)/gi, shift(2)],
    [/(вчера)/gi, shift(-1)],
    [/(сегодня)/gi, shift(0)],
    [/(завтра)/gi, shift(1)],
  ];
  let out = query;
  for (const [re, date] of map) {
    // границы через lookaround: не трогаем «вчерашнем», «завтрашний» и т.п.
    out = out.replace(re, (m, _g, off: number, full: string) => {
      const before = off > 0 ? full[off - 1] : "";
      const after = off + m.length < full.length ? full[off + m.length] : "";
      if (/[а-яёa-z]/i.test(before) || /[а-яёa-z]/i.test(after)) return m;
      return date;
    });
  }
  return out;
}

/** Запрос: хвост после явного «найди в интернете/сети/погугли», иначе сама фраза. */
function extractQuery(t: string): string {
  let m = t.match(/(?:найди|поищи|узнай)\s+(?:в\s+(?:интернете|сети)|погугли)\s+(.+)/);
  if (m) return m[1].trim();
  m = t.match(/^погугли\s+(.+)/);
  if (m) return m[1].trim();
  m = t.match(/^что\s+пишут\s+в\s+(?:интернете|сети)\s+(?:о|об|про)\s+(.+)/);
  if (m) return m[1].trim();
  // английские команды (этап 33)
  m = t.match(/^google\s+(.+)/);
  if (m) return m[1].trim();
  m = t.match(/^(?:search|look up)(?: the)? (?:web|internet)(?: for)?\s+(.+)/);
  if (m) return m[1].trim();
  m = t.match(/^(?:find|look up) (.+?) (?:on the internet|online)$/);
  if (m) return m[1].trim();
  return t;
}

/** Курс валюты: base → target (по умолчанию — валюта страны пользователя). */
async function execCurrencyRate(intent: Intent, ctx: SkillContext): Promise<boolean> {
  const base = String(intent.params.base ?? "USD").toUpperCase();
  const targetExplicit = String(intent.params.target ?? "").toUpperCase();
  ctx.typing(true);
  setState("searching", 90000);
  try {
    const target = targetExplicit || (await localCurrency());
    if (target === base) {
      ctx.reply(L(`Курс ${base} к ${base} — это всегда один. Скажите, к какой валюте считать.`, `The rate of ${base} to ${base} is always one. Tell me which currency to convert to.`), "ok");
      return true;
    }
    const resp = await invoke<string>("exchange_rate", { base, target });
    const [rateStr, date, , tgt] = resp.split("|");
    const rate = Number(rateStr);
    ctx.logChat("artus", L(`Курс ${base}→${tgt}: ${rate.toFixed(2)}${date ? ` (${date})` : ""}`, `Rate ${base}→${tgt}: ${rate.toFixed(2)}${date ? ` (${date})` : ""}`), true, "web:currency");
    const chat = L(
      `Курс ${base} → ${tgt}: ${rate.toFixed(2)}${date ? ` (обновлено ${date})` : ""}`,
      `${base} → ${tgt} rate: ${rate.toFixed(2)}${date ? ` (updated ${date})` : ""}`,
    );
    // голос: целая часть + дробная как «копейки» — иначе TTS округляет 2.94 до «три»;
    // в EN — простые цифры, TTS их читает нормально
    let spoken: string;
    if (getLang() === "en") {
      spoken = `${rate.toFixed(2)} ${tgt}`;
    } else {
      const whole = Math.floor(rate);
      const cents = Math.round((rate - whole) * 100);
      const forms = CURRENCY_STEMS.find(([, c]) => c === tgt)?.[2] ?? [tgt, tgt, tgt];
      const unit = plural(whole, forms);
      spoken = `${numWordsRu(whole)} ${unit}`;
      if (cents > 0) {
        spoken += ` ${numToRu(cents)} ${plural(cents, ["копейка", "копейки", "копеек"])}`;
      }
    }
    ctx.addMsg("artus", chat, "ok");
    ctx.reply("", "ok", spoken);
  } catch (e) {
    ctx.logChat("artus", L(`Курс ${base}→${targetExplicit || "авто"}: ошибка (${e})`, `Rate ${base}→${targetExplicit || "auto"}: error (${e})`), false, "web:currency");
    ctx.reply(String(e), "error");
  } finally {
    ctx.typing(false);
  }
  return true;
}

const skill: Skill = {
  id: "webanswer",
  get name() { return L("Ответы из интернета", "Web answers"); },
  get desc() {
    return L(
      "«найди в интернете, с каким счётом сыграл Спартак» — ответ голосом, сайт не открывается",
      "«search the web for last night's score» — spoken answer, no site is opened",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();

    // курсы валют: «курс доллара», «сколько стоит евро», «доллар к тенге»
    const stems = findCurrencyStems(t);
    if (stems.length && /курс|сколько|стоит|обмен/.test(t)) {
      return {
        kind: "currencyRate",
        params: {
          base: stems[0],
          target: stems[1] ?? "",
          phrase: text,
        },
        reply: "",
      };
    }

    // явные запросы на поиск (этап 17): «найди в интернете/сети X», «погугли X»,
    // «что пишут в интернете про X» — до спортивных вопросов
    if (
      /^(?:найди|поищи|узнай)\s+(?:в\s+интернете|в\s+сети)(?![а-яё])/.test(t) ||
      /^погугли(?![а-яё])/.test(t) ||
      /^что\s+пишут\s+в\s+(?:интернете|сети)(?![а-яё])/.test(t) ||
      /^google\s+/.test(t) ||
      /^(?:search|look up)(?: the)? (?:web|internet)(?![a-z])/.test(t) ||
      /^(?:find|look up) .+ (?:on the internet|online)$/.test(t)
    ) {
      const query = extractQuery(t);
      if (query) return { kind: "webAnswer", params: { query, phrase: text }, reply: L("Ищу в интернете", "Searching the web") };
    }
    if (!QUESTION_RE.test(t)) return null;
    // счёт матча и т.п. — тоже наш случай, даже без «в интернете»
    if (!/(сч(е|ё)т|выиграл|матча|сыграл|игры)/.test(t)) return null;
    const query = extractQuery(t);
    if (!query) return null;
    return { kind: "webAnswer", params: { query, phrase: text }, reply: L("Ищу в интернете", "Searching the web") };
  },

  tools: [
    {
      sig: "webAnswer {query}",
      get desc() {
        return L(
          "быстрый ответ из интернета БЕЗ открытия браузера: поиск + пересказ локальной моделью со ссылками на источники. Вопросы про счёт матчей, результаты, факты, новости. query — поисковый запрос",
          "a quick answer from the web WITHOUT opening the browser: search + retelling by the local model with source links. Questions about match scores, results, facts, news. query — the search query",
        );
      },
    },
    {
      sig: "currencyRate {base?, target?}",
      get desc() {
        return L(
          "курс валюты по официальному курсу обмена: base — код валюты (USD, EUR, KZT…), target — код валюты, в которой считать (не указана — валюта страны пользователя). Для «курс доллара», «сколько стоит евро»",
          "currency exchange rate: base — currency code (USD, EUR, KZT…), target — currency code to convert into (omitted — the user's country currency)",
        );
      },
    },
  ],
  kinds: ["webAnswer", "currencyRate"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind === "currencyRate") return execCurrencyRate(intent, ctx);
    const raw = String(intent.params.query ?? "").trim();
    if (!raw) return false;
    // «вчера/сегодня/завтра» → конкретные даты: поисковик их не понимает
    const query = resolveRelativeDates(raw);
    ctx.typing(true);
    // голосовое уведомление; когда оно прозвучало — ядро переходит в «ИЩУ»
    void speak(L("Подождите, ищу информацию в сети", "One moment, I'm searching the web"), true).then(() => {
      if (getState() === "idle") setState("searching", 150000);
    });
    try {
      ctx.logChat("artus", L(`Поиск в сети: «${query}»`, `Web search: «${query}»`), true, "web:query");
      const search = await invoke<string>("web_answer", { query });
      if (!search.trim()) throw new Error(L("пусто", "empty"));
      const pages = (search.match(/ИСТОЧНИК \d+:/g) ?? []).length;
      ctx.logChat("artus", L(`Поиск «${query}»: ${search.length} симв., страниц скачано ${pages}`, `Search «${query}»: ${search.length} chars, ${pages} pages downloaded`), true, "web:search");
      const phrase = String(intent.params.phrase ?? query);
      const now = new Date().toLocaleString(getLang() === "en" ? "en-US" : "ru-RU", { dateStyle: "full", timeStyle: "short" });
      const answer = await summarize(
        search,
        getLang() === "en"
          ? [
              `The user's question: ${phrase}.`,
              `Now: ${now}. So «yesterday» is ${formatDate(new Date(Date.now() - 86400000))}, «today» is ${formatDate(new Date())}, «tomorrow» is ${formatDate(new Date(Date.now() + 86400000))}.`,
              "Below are the SOURCES (page texts from the search results).",
              "Answer BRIEFLY — one or two sentences in English, using ONLY the sources.",
              "Give numbers, the match score and dates exactly. If the sources have no answer — say in one sentence that they didn't.",
            ].join("\n")
          : [
              `Вопрос пользователя: ${phrase}.`,
              `Сейчас: ${now}. Значит «вчера» — ${formatDate(new Date(Date.now() - 86400000))}, «сегодня» — ${formatDate(new Date())}, «завтра» — ${formatDate(new Date(Date.now() + 86400000))}.`,
              "Ниже — ИСТОЧНИКИ (текст страниц из поисковой выдачи).",
              "Ответь КРАТКО — одно-два предложения по-русски, используя ТОЛЬКО источники.",
              "Цифры, счёт матча, даты приводи точно. Если ответа в источниках нет — одним предложением скажи, чего там не было.",
            ].join("\n"),
      );
      if (!answer.trim()) throw new Error(L("нет ответа", "no answer"));
      ctx.logChat("artus", L(`Ответ из сети: ${answer.length} симв. (${pages} источн.)`, `Answer from the web: ${answer.length} chars (${pages} sources)`), true, "web:answer");
      ctx.addMsg("artus", answer, "ok");
      // источники — отдельным сообщением: пользователь видит, откуда ответ
      const urls = [...search.matchAll(/^ИСТОЧНИК \d+: (\S+)\s*$/gm)].map((mm) => mm[1]);
      if (urls.length) {
        ctx.addMsg("artus", L(`Источники:\n${urls.map((u) => `• ${u}`).join("\n")}`, `Sources:\n${urls.map((u) => `• ${u}`).join("\n")}`));
      }
      const spoken = answer.length > 300 ? answer.slice(0, 300) + "…" : answer;
      ctx.reply("", "ok", spoken);
    } catch (e) {
      // поиска нет/пусто — открываем обычный поиск в браузере (честно в журнал)
      ctx.logChat("artus", L(`Поиск «${query}» не удался (${e instanceof Error ? e.message : e}) — открываю браузер`, `Search «${query}» failed (${e instanceof Error ? e.message : e}) — opening the browser`), false, "web:fallback");
      ctx.reply(
        L("В интернете не нашла. Открываю поиск в браузере.", "I found nothing on the web. Opening the search in the browser."),
        "",
        L("Не нашла ответ — открываю поиск.", "No answer found — opening the search."),
      );
      const q = encodeURIComponent(query);
      await openUrl(`https://duckduckgo.com/?q=${q}`).catch(() => {});
    } finally {
      ctx.typing(false);
    }
    return true;
  },
};

registerSkill(skill);
