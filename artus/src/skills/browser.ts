/**
 * Управление браузером Firefox (WebDriver BiDi, Rust: browser.rs):
 * «открой вкладку ютуб», «закрой вкладку 2», «закрой браузер»,
 * «какие вкладки открыты», «переключись на вкладку 1»,
 * «что на странице», «перескажи статью», «напиши в чат …».
 *
 * Firefox при необходимости запускается сам с отладочным портом и отдельным
 * профилем (основной профиль пользователя не трогается). Для ввода в поле
 * страницы поле должно быть в фокусе (клик в него); Enter отправляет
 * настоящий keyDown — с ним работают формы и чаты.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { parseSiteClose, translit } from "../brain";
import { L, getLang } from "../i18n";
import { loadSettings } from "../settings";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";
import { withTimeout } from "../util";

interface PageData { title: string; url: string; text: string; truncated: boolean }

/** Популярные сайты по-русски → адрес (для «открой вкладку ютуб»). */
const KNOWN: Record<string, string> = {
  "ютуб": "youtube.com", "youtube": "youtube.com",
  "гугл": "google.com", "google": "google.com",
  "яндекс": "yandex.ru", "почта": "mail.ru",
  "вк": "vk.com", "вконтакте": "vk.com",
  "твич": "twitch.tv", "википеди": "wikipedia.org",
  "гитхаб": "github.com", "кинопоиск": "kinopoisk.ru",
  "авито": "avito.ru", "озон": "ozon.ru",
};

/** Известный сайт или домен → URL; иначе null (решает ядро: программа/поиск). */
function siteUrl(raw: string): string | null {
  const t = raw.trim().toLowerCase().replace(/ё/g, "е");
  if (!t) return null;
  for (const [name, url] of Object.entries(KNOWN)) {
    if (t.startsWith(name)) return `https://www.${url}`;
  }
  // похоже на домен: «example.com», «news.ycombinator.com»
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(t.replace(/\s+/g, ""))) {
    return `https://${t.replace(/\s+/g, "")}`;
  }
  return null;
}

/** Кандидат после «вкладку …» → URL: сайт из словаря, домен или поиск. */
function targetUrl(raw: string): string {
  const t = raw.trim();
  return siteUrl(t) ?? `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}

/** «2», «вторую», «№3» → номер; undefined — не число. */
function tabNumber(s: string): number | undefined {
  const words: Record<string, number> = {
    "первую": 1, "первый": 1, "вторую": 2, "второй": 2, "третью": 3,
    "третий": 3, "четвертую": 4, "пятую": 5, "шестую": 6,
    "седьмую": 7, "восьмую": 8, "девятую": 9, "десятую": 10,
  };
  const w = s.trim().toLowerCase();
  if (words[w]) return words[w];
  const m = w.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : undefined;
}

/** Пересказ текста локальной моделью (llm_decide, action=chat); export — для webanswer. */
export async function summarize(text: string, phrase: string): Promise<string> {
  const settings = loadSettings();
  const en = getLang() === "en";
  const dec = await withTimeout(
    invoke<{ action: string; text?: string }>("llm_decide", {
      engine: settings.llmEngine ?? "builtin",
      model: settings.llmModel,
      schema: JSON.stringify({
        type: "object",
        properties: {
          action: { type: "string", enum: ["chat"] },
          text: { type: "string" },
        },
        required: ["action"],
      }),
      system: en
        ? [
            "You are ARTUS. The user asks you to summarize a web page's text.",
            "Below is the page text. Respond ONLY with JSON {\"action\":\"chat\",\"text\":\"<brief summary in English, 3-5 sentences>\"}.",
            "If the text is empty or says nothing — say so honestly in text.",
            "",
            "PAGE TEXT:",
            text,
          ].join("\n")
        : [
            "Ты АРТУС. Пользователь просит пересказать текст веб-страницы.",
            "Ниже текст страницы. Отвечай ТОЛЬКО JSON {\"action\":\"chat\",\"text\":\"<краткий пересказ по-русски, 3-5 предложений>\"}.",
            "Если текст пустой или не о чём — честно скажи это в text.",
            "",
            "ТЕКСТ СТРАНИЦЫ:",
            text,
          ].join("\n"),
      history: [],
      phrase,
    }),
    120_000,
    L("Модель не ответила за 2 минуты.", "The model did not answer within 2 minutes."),
  );
  return dec.text ?? "";
}


// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "browser",
  get name() { return L("Браузер", "Browser"); },
  get desc() {
    return L(
      "вкладки Firefox: «открой вкладку …», «закрой вкладку/браузер», «что на странице», «перескажи статью», «напиши в чат …»",
      "Firefox tabs: «open tab …», «close tab/browser», «what's on the page», «summarize the article», «type in the chat …»",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();
    // «открой на твиче/twitch <канал>» — маршрут brain→ytplay (выбор канала
    // с нормализацией «_»), НЕ вкладка управляемого Firefox: раньше эта фраза
    // перехватывалась общим «открой …» и открывала корень twitch.tv
    // с перезапуском Firefox под управление
    if (/^(открой|зайди|создай)/.test(t) && /на\s+(?:твич[е]?|twitch)\s+\S/.test(t)) {
      return null;
    }
    // «открой на ютубе/youtube <канал>» — то же: маршрут brain → CHANNEL_SITES
    // (открытие канала/поиска по платформе), а не корень youtube.com
    // (кейс 2026-11-10: «открой на youtube канал шумора» → корень ютуба)
    if (/^(открой|зайди|создай)/.test(t) && /на\s+(?:ютуб[е]|ютюб[е]?|youtube)\s+\S/.test(t)) {
      return null;
    }
    // мьют вкладок БЕЗ фокусировки (кейс 2026-11-10: смотрят два стрима —
    // «выключи звук твича» не должен вырывать окно на передний план):
    // «выключи/включи/переключи звук [X] на твиче/ютубе», «выключи звук твича»
    let mm = t.match(/^(выключи|убери|включи|верни|переключи)\s+(?:звук|мьют)\s+(.+)$/);
    if (mm && /(твич|twitch|ютуб|youtube|вкладк|текущ)/.test(mm[2])) {
      const mode = /^(выключи|убери)/.test(mm[1]) ? "mute" : /^(включи|верни)/.test(mm[1]) ? "unmute" : "toggle";
      const site = /твич|twitch/i.test(mm[2]) ? "twitch" : /ютуб|ютюб|youtube/i.test(mm[2]) ? "youtube" : "";
      const name = mm[2]
        .replace(/^(?:на\s+)?(?:твич[а-яё]*|twitch)\s+/i, "")
        .replace(/^(?:на\s+)?(?:ютуб[а-яё]*|ютюб[а-яё]*|youtube)\s+/i, "")
        .replace(/^(?:на\s+)?(?:твич[а-яё]*|twitch)$/i, "")
        .replace(/\s+(?:на\s+)?(?:твич[а-яё]*|twitch)$/i, "")
        .replace(/\s+(?:на\s+)?(?:ютуб[а-яё]*|ютюб[а-яё]*|youtube)$/i, "")
        .replace(/^(?:вкладк[а-яё]*|текущ[а-яё]*)\s+/i, "")
        .replace(/\s+(?:вкладк[а-яё]*)$/i, "")
        .trim();
      return {
        kind: "tabMute",
        params: { mode, site, name },
        reply: L("Переключаю звук вкладки", "Switching the tab sound"),
      };
    }
    // en: mute/unmute/toggle (the) sound (on twitch|youtube) (tab) (name)
    mm = t.match(/^(mute|unmute|toggle)\s+(?:the\s+)?(?:sound|audio)(?:\s+on\s+(twitch|youtube))?(?:\s+tab)?(?:\s+(.+))?$/);
    if (mm) {
      const site = mm[2] ?? "";
      return {
        kind: "tabMute",
        params: { mode: mm[1], site, name: (mm[3] ?? "").trim() },
        reply: L("Переключаю звук вкладки", "Switching the tab sound"),
      };
    }
    const browserWord = /(вкладк|браузер|firefox|фаерфокс|файрфокс)/.test(t);

    // закрыть браузер / вкладку (номер до или после слова «вкладку»)
    let m = t.match(/^закрой\s+(браузер|firefox|фаерфокс|файрфокс)$/);
    if (m) return { kind: "browserCloseBrowser", params: {}, reply: L("Закрываю браузер", "Closing the browser") };
    // «закрой вкладку твич/twitch/ютуб/youtube», «закрой все вкладки твича»,
    // «закрой канал X на твиче/ютубе» — маршрут сайтов: в resolve_tab запрос
    // «твич»/«ютуб» кириллицей twitch.tv/youtube.com не находит, а несколько
    // вкладок требуют выбора (дизамбигуация — в siteClose модуля ytplay)
    if (/^закр/.test(t) && /(?:твич|twitch|ютуб|ютюб|youtube)/.test(t)) {
      const close = parseSiteClose(t);
      if (close) return close;
    }
    m = t.match(/^закрой\s+(?:вкладку|таб)\s*(.*)$/);
    if (m) {
      const n = tabNumber(m[1] ?? "");
      const rest = (m[1] ?? "").trim();
      return n !== undefined
        ? { kind: "browserCloseTab", params: { index: n }, reply: "" }
        : rest
          ? { kind: "browserCloseTab", params: { query: rest }, reply: "" }
          : { kind: "browserCloseTab", params: { index: 1 }, reply: "" };
    }
    m = t.match(/^закрой\s+(.+?)\s+вкладк\w*$/);
    if (m) {
      const n = tabNumber(m[1]);
      return n !== undefined
        ? { kind: "browserCloseTab", params: { index: n }, reply: "" }
        : { kind: "browserCloseTab", params: { query: m[1] }, reply: "" };
    }
    // список вкладок
    if (/^(список|какие)\s+(вкладок|вкладки|табов)|сколько\s+вкладок|покажи\s+вкладки/.test(t)) {
      return { kind: "browserTabs", params: {}, reply: L("Смотрю вкладки", "Looking at the tabs") };
    }
    // переключиться на вкладку: по номеру («вкладку 2», «на вторую вкладку»)
    // или по названию/сайту («на вкладку youtube», «вкладку википедия»)
    m = t.match(/^(?:переключись|перейди)\s+(?:на\s+)?вкладк[а-яё]*\s+(.+)$/);
    if (m) {
      const n = tabNumber(m[1]);
      return n !== undefined
        ? { kind: "browserSwitchTab", params: { index: n }, reply: "" }
        : { kind: "browserSwitchTab", params: { query: m[1] }, reply: "" };
    }
    m = t.match(/^(?:переключись|перейди)\s+на\s+(.+?)\s+вкладк[а-яё]*$/);
    if (m) {
      const n = tabNumber(m[1]);
      return n !== undefined
        ? { kind: "browserSwitchTab", params: { index: n }, reply: "" }
        : { kind: "browserSwitchTab", params: { query: m[1] }, reply: "" };
    }
    // открыть браузер / вкладку
    if (/^(открой|запусти|включи)\s*(браузер|firefox|фаерфокс|файрфокс)$/.test(t)) {
      return { kind: "browserOpen", params: { url: "about:newtab" }, reply: L("Открываю браузер", "Opening the browser") };
    }
    m = t.match(/^(?:открой|создай)\s+(?:нов(?:ую|ая)\s+)?вкладку\s*(.*)$/);
    if (m) {
      return { kind: "browserOpen", params: { url: targetUrl(m[1] ?? "") }, reply: L("Открываю вкладку", "Opening the tab") };
    }
    if (browserWord && /^(открой|зайди)\s+(?:на\s+)?сайт\s+(.+)$/.test(t)) {
      m = t.match(/^(?:открой|зайди)\s+(?:на\s+)?сайт\s+(.+)$/);
      return { kind: "browserOpen", params: { url: targetUrl(m![1]) }, reply: L("Открываю сайт", "Opening the site") };
    }
    // «открой ютуб», «зайди на хабр», «открой example.com» — управляемый Firefox
    // вместо системного openUrl (тот открывает браузер пользователя по умолчанию).
    // Только известные сайты/домены: «открой стим» остаётся запуском программы.
    m = t.match(/^(?:открой|зайди)\s+(?:на\s+)?(?:сайт\s+)?(.+)$/);
    if (m) {
      const url = siteUrl(m[1]);
      if (url) return { kind: "browserOpen", params: { url }, reply: L("Открываю в браузере", "Opening in the browser") };
    }
    // пересказ статьи
    if (/перескажи|о чем (эта )?статья|кратк\w* о (статье|странице|сайте)|что за статья/.test(t)) {
      return { kind: "browserSummarize", params: { phrase: text }, reply: L("Читаю страницу и пересказываю", "Reading the page and summarizing") };
    }
    // чтение страницы вслух
    if (/прочитай (страницу|статью|сайт) вслух|зачитай (страницу|статью)/.test(t)) {
      return { kind: "browserReadAloud", params: {}, reply: L("Читаю страницу вслух", "Reading the page aloud") };
    }
    // что на странице / прочитай страницу
    if (/^(что|какая информация)\s*(на странице|в браузере|на сайте)|прочитай\s+(страницу|сайт)|что написано на странице/.test(t)) {
      return { kind: "browserReadPage", params: {}, reply: L("Читаю страницу", "Reading the page") };
    }
    // полный экран видео: «разверни видео», «во весь экран», «на весь экран»,
    // просто «весь экран» — STT слышит по-разному: «сделаем весь экран»,
    // «открой видео весь экран» (раньше такое уходило в LLM → Win+↑ → снап,
    // или в openApp → «VideoLAN Website»). Lookbehind у guard: «разверни»
    // содержит «верни» — без него «разверни видео» не срабатывал никогда (нашёл тест)
    if (/разверни (видео|ролик|фильм)|весь экран|полный экран/.test(t)
        && !/(?<![а-яё])(?:выйди|верни|убери|закрой|сверни)/.test(t)) {
      return { kind: "browserPressKey", params: { key: "fullscreen" }, reply: L("Разворачиваю видео", "Making the video fullscreen") };
    }
    // «выйти из полноэкранного режима» — «полного» не ловит, добавлены варианты
    if (/выйди?[а-яё]* (из )?(полного|полноэкранн\w*)|верни (экран|как было|обратно)|убери (полный|весь) экран|сверни видео/.test(t)) {
      return { kind: "browserPressKey", params: { key: "esc" }, reply: L("Возвращаю окно", "Restoring the window") };
    }
    // воспроизведение/пауза: направленно — по состоянию <video> активной
    // вкладки (без браузера или без видео — медиа-клавиша сфокусированному окну)
    if (/^(воспроизведи|воспроизвести|плей|play|играть|продолжить воспроизведение|возобнови( воспроизведение| видео| ролик| фильм)?)$/.test(t)
        || /^(нажми|жми|нажим)\s+(на\s+)?(воспроизвед\w*|плей|play|играть|продолж\w*)$/.test(t)
        || /^(продолж|возобнови)\s+(видео|ролик|фильм)$/.test(t)) {
      return { kind: "browserVideo", params: { play: true }, reply: "" };
    }
    if (/^пауза$/.test(t)
        || /^(нажми|жми|нажим)\s+(на\s+)?пауз\w*$/.test(t)
        || /^(поставь|останови|приостанови)\s+(видео|ролик|фильм)?\s*(на\s+)?пауз\w*$/.test(t)
        || /^(поставь|останови)\s+видео$/.test(t)) {
      return { kind: "browserVideo", params: { play: false }, reply: "" };
    }
    // звук видео — тумблер клавишей «m»: и «включи», и «выключи»
    // (плеер сам переключает состояние, знать его не нужно)
    if (/звук/.test(t) && /(видео|ролик|фильм)/.test(t)
        && /(включи|выключи|убери|верни|сделай|поставь)/.test(t)) {
      return { kind: "browserPressKey", params: { key: "m" }, reply: L("Переключаю звук видео", "Toggling the video sound") };
    }
    if (/^(нажми|жми)\s+(на\s+)?пробел$/.test(t)) {
      return { kind: "browserPressKey", params: { key: "space" }, reply: "" };
    }
    // ввести текст в поле/чат на странице
    m = t.match(/^(?:напиши|впиши|напечатай|введи)\s+(?:в\s+)?(чат|комментарий|поле|страницу|форму|поиск)\s*([^]*)$/);
    if (m) {
      const rest = (m[2] ?? "").trim();
      if (!rest) return null;
      const submit = /^(чат|комментарий)/.test(m[1]);
      return { kind: "browserType", params: { text: rest, submit }, reply: L("Ввожу текст", "Typing the text") };
    }
    // «что там по теме …» — не перехватываем, остаётся поиском
    return null;
  },

  tools: [
    {
      sig: "browserOpen {url}",
      get desc() {
        return L(
          "открыть URL в НОВОЙ вкладке Firefox и переключиться на неё. Ссылку передавай полной (https://…)",
          "open a URL in a NEW Firefox tab and switch to it. Pass the full link (https://…)",
        );
      },
    },
    {
      sig: "browserTabs {}",
      get desc() {
        return L(
          "список открытых вкладок Firefox (номер, заголовок, адрес) — вызови перед закрытием/переключением по номеру",
          "list of open Firefox tabs (number, title, address) — call it before closing/switching by number",
        );
      },
    },
    {
      sig: "browserCloseTab {index?, query?}",
      get desc() {
        return L(
          "закрыть вкладку: по номеру из browserTabs ИЛИ по подстроке названия/адреса (query=\"youtube\")",
          "close a tab: by number from browserTabs OR by a substring of the title/address (query=\"youtube\")",
        );
      },
      dangerous: true,
    },
    {
      sig: "browserSwitchTab {index?, query?}",
      get desc() {
        return L(
          "переключиться на вкладку: по номеру ИЛИ по подстроке названия/адреса (query=\"youtube\")",
          "switch to a tab: by number OR by a substring of the title/address (query=\"youtube\")",
        );
      },
    },
    {
      sig: "tabMute {query?, mode}",
      get desc() {
        return L(
          "выключить/включить звук вкладки Firefox БЕЗ её фокусировки: mode — \"mute\"|\"unmute\"|\"toggle\"; query — сайт или канал (\"twitch.tv\", \"youtube.com\", имя канала), не указано — активная вкладка",
          "mute/unmute a Firefox tab WITHOUT focusing it: mode — \"mute\"|\"unmute\"|\"toggle\"; query — site or channel (\"twitch.tv\", \"youtube.com\", channel name), omitted — active tab",
        );
      },
    },
    {
      sig: "browserReadPage {index?}",
      get desc() {
        return L(
          "текст страницы из Firefox (заголовок, адрес, текст). Вопросы о содержимом открытой страницы — сначала читай эту вкладку",
          "page text from Firefox (title, address, text). Questions about the open page's content — read this tab first",
        );
      },
    },
    {
      sig: "browserType {text, submit?}",
      get desc() {
        return L(
          "ввести текст в поле в фокусе активной вкладки Firefox; submit=true — нажать Enter после ввода (отправить в чат/поиск). Поле должно быть в фокусе — сначала попроси пользователя кликнуть в него",
          "type text into the focused field of the active Firefox tab; submit=true — press Enter after typing (send to chat/search). The field must be focused — first ask the user to click into it",
        );
      },
    },
    {
      sig: "browserPressKey {key}",
      get desc() {
        return L(
          "клавиша в активную вкладку Firefox: fullscreen — развернуть видео во весь экран, esc — выйти из полного экрана, k — пауза/продолжить видео, m — включить/выключить звук видео, left/right — перемотка. Используй для управления видео на YouTube и других плеерах",
          "a key into the active Firefox tab: fullscreen — make the video fullscreen, esc — exit fullscreen, k — pause/resume video, m — toggle video sound, left/right — seek. Use it to control video on YouTube and other players",
        );
      },
    },
    {
      sig: "browserVideo {play}",
      get desc() {
        return L(
          "включить воспроизведение (play=true) или поставить на паузу (play=false) видео в АКТИВНОЙ вкладке Firefox — умнее клавиши: не меняет состояние, если оно уже нужное. Для «воспроизведи»/«пауза» используй этот инструмент",
          "play (play=true) or pause (play=false) the video in the ACTIVE Firefox tab — smarter than the key: does not change state if it is already right. For «play»/«pause» use this tool",
        );
      },
    },
    {
      sig: "browserCloseBrowser {}",
      get desc() {
        return L(
          "закрыть Firefox целиком (только если АРТУС его запускал)",
          "close Firefox entirely (only if ARTUS launched it)",
        );
      },
      dangerous: true,
    },
  ],
  kinds: [
    "tabMute",
    "browserOpen", "browserTabs", "browserCloseTab", "browserSwitchTab",
    "browserReadPage", "browserSummarize", "browserReadAloud", "browserType",
    "browserPressKey", "browserVideo", "browserCloseBrowser",
  ],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    try {
      switch (intent.kind) {
        case "browserOpen": {
          const url = String(intent.params.url ?? "").trim();
          if (!url) return false;
          ctx.typing(true);
          const title = await invoke<string>("browser_open", { url });
          ctx.reply(L(`Открыла вкладку: ${title}`, `Opened tab: ${title}`), "ok", L("Открыла вкладку", "Opened the tab"));
          return true;
        }
        case "browserTabs": {
          ctx.typing(true);
          const tabs = await invoke<{ index: number; title: string; url: string }[]>("browser_tabs");
          if (!tabs.length) {
            ctx.reply(L("В Firefox нет открытых вкладок.", "No open tabs in Firefox."), "");
          } else {
            ctx.addMsg(
              "artus",
              L(
                `Вкладки Firefox:\n${tabs.map((x) => `${x.index}. ${x.title || x.url}`).join("\n")}`,
                `Firefox tabs:\n${tabs.map((x) => `${x.index}. ${x.title || x.url}`).join("\n")}`,
              ),
              "ok",
            );
            ctx.reply("", "ok", L(`Вкладок: ${tabs.length}`, `Tabs: ${tabs.length}`));
          }
          return true;
        }
        case "browserCloseTab": {
          const index = Number(intent.params.index ?? intent.params.tabIndex ?? 1);
          ctx.typing(true);
          const msg = await invoke<string>("browser_close_tab", { index });
          ctx.reply(msg, "ok", L("Вкладку закрыла", "Tab closed"));
          return true;
        }
        case "tabMute": {
          const mode = String(intent.params.mode ?? "toggle");
          const name = String(intent.params.name ?? "").trim();
          const site = String(intent.params.site ?? "");
          // без имени — все вкладки сайта; сайта нет — активная вкладка (query=null)
          const query = name
            ? translit(name)
            : site === "twitch" ? "twitch.tv" : site === "youtube" ? "youtube.com" : "";
          ctx.typing(true);
          try {
            const res = await invoke<{ results: { title: string; url: string; state: string }[] }>(
              "browser_mute_tab",
              { query: query || null, mode },
            );
            const rs = res.results ?? [];
            if (!rs.length) {
              ctx.reply(L("Такую вкладку не нашла — скажите «какие вкладки», покажу список.", "Couldn't find such a tab — say “what tabs are open” and I will show the list."), "error");
              return true;
            }
            const lines = rs.map((r) => {
              const t = r.title || r.url;
              if (r.state === "muted") return L(`«${t}» — звук выключила`, `“${t}” — muted`);
              if (r.state === "unmuted") return L(`«${t}» — звук включила`, `“${t}” — unmuted`);
              if (r.state === "no-media") return L(`«${t}» — видео/аудио на вкладке нет`, `“${t}” — no media on the tab`);
              return L(`«${t}» — не получилось`, `“${t}” — failed`);
            });
            ctx.reply(lines.join("\n"), "ok", L("Звук вкладки переключила", "Tab sound switched"));
            return true;
          } catch (e) {
            ctx.reply(String(e), "error");
            return true;
          } finally {
            ctx.typing(false);
          }
        }
        case "browserSwitchTab": {
          const index = Number(intent.params.index ?? intent.params.tabIndex ?? 0);
          const query = String(intent.params.query ?? "").trim();
          if ((!index || index < 1) && !query) {
            ctx.reply(
              L(
                "На какую вкладку переключиться? Скажите «какие вкладки» — покажу список.",
                "Which tab should I switch to? Tell me the tab number or name.",
              ),
              "error",
            );
            return true;
          }
          ctx.typing(true);
          try {
            const msg = await invoke<string>("browser_switch_tab", {
              index: index >= 1 ? index : null,
              query: query || null,
            });
            ctx.reply(msg, "ok");
          } catch (e) {
            // вкладки с таким названием нет — открываем новую по адресу
            if (query && /не найдена/.test(String(e))) {
              const title = await invoke<string>("browser_open", { url: targetUrl(query) });
              ctx.reply(
                L(`Такой вкладки не было — открыла новую: ${title}`, `There was no such tab — opened a new one: ${title}`),
                "ok",
                L("Открыла новую вкладку", "Opened a new tab"),
              );
            } else {
              throw e;
            }
          }
          return true;
        }
        case "browserReadPage":
        case "browserReadAloud": {
          ctx.typing(true);
          const page = await invoke<PageData>("browser_read_page", { limit: 6000 });
          const body = `📄 ${page.title || page.url}\n${page.url}\n\n${page.text}${page.truncated ? "…" : ""}`;
          ctx.addMsg("artus", body, "ok");
          if (intent.kind === "browserReadAloud") {
            const spoken = page.text.slice(0, 350) + (page.text.length > 350 ? "…" : "");
            ctx.reply("", "ok", spoken || L("Страница пустая", "The page is empty"));
          } else {
            ctx.reply("", "ok", L(`Прочитала «${page.title || page.url}»`, `Read «${page.title || page.url}»`));
          }
          return true;
        }
        case "browserSummarize": {
          ctx.typing(true);
          const page = await invoke<PageData>("browser_read_page", { limit: 6000 });
          if (!page.text.trim()) {
            ctx.reply(L("На странице нет текста (картинки или пустая вкладка).", "No text on the page (images or an empty tab)."), "");
            return true;
          }
          const summary = await summarize(page.text, String(intent.params.phrase ?? L("перескажи статью", "summarize the article")));
          ctx.addMsg("artus", L(`Пересказ «${page.title || page.url}»:\n\n${summary}`, `Summary of «${page.title || page.url}»:\n\n${summary}`), "ok");
          ctx.reply("", "ok", summary.length > 200 ? L("Пересказ в чате", "Summary in the chat") : summary);
          return true;
        }
        case "browserType": {
          const text = String(intent.params.text ?? "").trim();
          if (!text) {
            ctx.reply(L("Что именно ввести на странице?", "What exactly should I type on the page?"), "error");
            return true;
          }
          ctx.typing(true);
          const submit = intent.params.submit === true;
          const msg = await invoke<string>("browser_type", { text, submit });
          ctx.reply(msg, "ok", submit ? L("Отправила", "Sent") : L("Ввела текст", "Text entered"));
          return true;
        }
        case "browserVideo": {
          const play = intent.params.play !== false;
          ctx.typing(true);
          // браузер не запущен или в активной вкладке нет видео → медиа-клавиша
          // сфокусированному окну (плеер вне браузера); Firefox ради «паузы»
          // не запускаем
          let handled = false;
          try {
            const st = await invoke<{ running: boolean }>("browser_status");
            if (st.running) {
              const msg = await invoke<string>("browser_video_control", { play });
              ctx.reply(msg, "ok");
              handled = true;
            }
          } catch {
            // NO_VIDEO или связи нет — ниже медиа-клавиша
          }
          if (!handled) {
            try {
              const msg = await invoke<string>("media_key", {
                action: play ? "resume" : "pause",
                count: 1,
              });
              ctx.reply(msg, "ok");
            } catch (e) {
              ctx.reply(String(e), "error");
            }
          }
          return true;
        }
        case "browserPressKey": {
          const key = String(intent.params.key ?? "").trim();
          if (!key) return false;
          ctx.typing(true);
          // Полноэкранное видео: окно браузера должно стать активным — иначе
          // синтетическая клавиша разворачивает видео в фоновом окне, панель
          // задач остаётся видимой, а соседние окна (оверлей АРТУСА) не
          // перекрываются. Сначала фокус (в fallback клик — сам фокусирует).
          if (key === "fullscreen" || key === "esc") {
            await invoke<string>("focus_window", {
              process: "firefox",
              title: "youtube|twitch|firefox|mozilla",
            })
              .then((title) => {
                // в журнал — какое окно реально получили в фокус
                ctx.logChat("artus", L(`фокус: ${title}`, `focus: ${title}`), true, "focus");
              })
              .catch((e) => {
                ctx.logChat("artus", L(`фокус не удался: ${e}`, `focus failed: ${e}`), false, "focus-fail");
              });
          }
          try {
            const msg = await invoke<string>("browser_press_key", { key });
            // диагностика: какой путь выбрался (BiDi-вкладка с видео)
            ctx.logChat("artus", msg, true, "key:bidi");
            ctx.reply(msg, "ok");
          } catch (e) {
            const raw = String(e);
            // NO_BIDI — Firefox без отладочного порта; NO_VIDEO — под нашим
            // управлением Firefox, но видео в другом браузере. Оба случая:
            // обычная клавиша в окно с видео, свой браузер не запускаем.
            if (!raw.includes("NO_BIDI") && !raw.includes("NO_VIDEO")) {
              throw e; // человекочитаемую ошибку сделает общий catch
            }
            // Firefox запущен пользователем (без отладочного порта) — запускать
            // свой экземпляр ради клавиши не надо. Но iframe-плеер получает
            // фокус клавиатуры ТОЛЬКО после клика по нему (иначе хоткеи
            // перехватывает родительская страница) — поэтому сначала клик
            // по центру окна, затем действие. Если окно браузера/плеера не
            // нашлось — Rust берёт текущее foreground-окно (VLC и др.).
            const CLICK_ARGS = {
              process: "firefox,chrome,msedge,yandex,opera,iptvplayer",
              title:
                "youtube|twitch|firefox|mozilla|chrome|edge|opera|yandex|player|iptv|кино|видео",
            };
            if (key === "fullscreen" || key === "esc" || key === "exit_fullscreen") {
              // двойной клик по плееру = переключатель фулскрина YouTube
              // (заходит и выходит, паузу не трогает). Состояние страницы
              // снаружи не видно (нет отладочного порта), поэтому честно
              // говорим «переключаю», а не «разворачиваю» — иначе при уже
              // развёрнутом видео ответ противоречит результату
              const msg = await invoke<string>("video_click_focus", {
                ...CLICK_ARGS,
                doubleClick: true,
              });
              ctx.logChat("artus", msg, true, "key:dblclick");
              ctx.reply(L("Переключаю полноэкранный режим", "Toggling fullscreen"), "ok", L("Выполняю", "Doing it"));
              return true;
            }
            const PRINTABLE: Record<string, string> = { fullscreen: "f", m: "m", k: "k" };
            const ch = PRINTABLE[key] ?? (/^[a-zа-яё0-9]$/i.test(key) ? key : null);
            if (ch) {
              const click = await invoke<string>("video_click_focus", {
                ...CLICK_ARGS,
                doubleClick: false,
              });
              ctx.logChat("artus", click, true, "key:click");
              const msg = await invoke<string>("media_key", { action: ch, count: 1 });
              ctx.logChat("artus", msg, true, "key:fallback");
              ctx.reply(L(`Нажала «${ch}»`, `Pressed «${ch}»`), "ok");
              return true;
            }
            throw e;
          }
          return true;
        }
        case "browserCloseBrowser": {
          ctx.typing(true);
          const msg = await invoke<string>("browser_close_browser");
          ctx.reply(msg, "ok", L("Закрыла браузер", "Browser closed"));
          return true;
        }
        default:
          return false;
      }
    } catch (e) {
      const raw = String(e);
      let msg = raw;
      // фронт матчит СТАБИЛЬНЫЙ КОД из бэкенда ([no-firefox] и т.п.), а не
      // локализованную подстроку: при смене формулировок ветки не умрут
      if (raw.includes("[no-firefox]") || /Firefox не найден|Firefox not found/.test(raw)) {
        msg = L(
          "Firefox не установлен. Установите его с mozilla.org — после этого я смогу открывать вкладки и читать страницы.",
          "Firefox is not installed. Install it from mozilla.org — then I will be able to open tabs and read pages.",
        );
      } else if (raw.includes("[no-debug-port]") || /отладочный порт|debugging port/.test(raw)) {
        msg = L(
          "Firefox не дал отладочный порт. Закройте Firefox полностью и попросите снова — я запущу его сама.",
          "Firefox did not expose the debug port. Close Firefox completely and ask again — I will start it myself.",
        );
      } else if (/нет поля в фокусе|no-focus|no input field/.test(raw)) {
        msg = L(
          "Кликните в поле ввода на странице (курсор должен мигать) — и повторите команду.",
          "Click into the input field on the page (the cursor should blink) — and repeat the command.",
        );
      }
      ctx.reply(msg, "error");
      return true;
    } finally {
      ctx.typing(false);
    }
  },
};

registerSkill(skill);
