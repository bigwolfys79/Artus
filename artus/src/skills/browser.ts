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
import { loadSettings } from "../settings";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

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
      system: [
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
    "Модель не ответила за 2 минуты.",
  );
  return dec.text ?? "";
}

/** Ограничение времени ожидания промиса — зависший движок не должен блокировать команду. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e); },
    );
  });
}

const skill: Skill = {
  id: "browser",
  name: "Браузер",
  desc: "вкладки Firefox: «открой вкладку …», «закрой вкладку/браузер», «что на странице», «перескажи статью», «напиши в чат …»",

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();
    const browserWord = /(вкладк|браузер|firefox|фаерфокс|файрфокс)/.test(t);

    // закрыть браузер / вкладку (номер до или после слова «вкладку»)
    let m = t.match(/^закрой\s+(браузер|firefox|фаерфокс|файрфокс)$/);
    if (m) return { kind: "browserCloseBrowser", params: {}, reply: "Закрываю браузер" };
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
      return { kind: "browserTabs", params: {}, reply: "Смотрю вкладки" };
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
      return { kind: "browserOpen", params: { url: "about:newtab" }, reply: "Открываю браузер" };
    }
    m = t.match(/^(?:открой|создай)\s+(?:нов(?:ую|ая)\s+)?вкладку\s*(.*)$/);
    if (m) {
      return { kind: "browserOpen", params: { url: targetUrl(m[1] ?? "") }, reply: "Открываю вкладку" };
    }
    if (browserWord && /^(открой|зайди)\s+(?:на\s+)?сайт\s+(.+)$/.test(t)) {
      m = t.match(/^(?:открой|зайди)\s+(?:на\s+)?сайт\s+(.+)$/);
      return { kind: "browserOpen", params: { url: targetUrl(m![1]) }, reply: "Открываю сайт" };
    }
    // «открой ютуб», «зайди на хабр», «открой example.com» — управляемый Firefox
    // вместо системного openUrl (тот открывает браузер пользователя по умолчанию).
    // Только известные сайты/домены: «открой стим» остаётся запуском программы.
    m = t.match(/^(?:открой|зайди)\s+(?:на\s+)?(?:сайт\s+)?(.+)$/);
    if (m) {
      const url = siteUrl(m[1]);
      if (url) return { kind: "browserOpen", params: { url }, reply: "Открываю в браузере" };
    }
    // пересказ статьи
    if (/перескажи|о чем (эта )?статья|кратк\w* о (статье|странице|сайте)|что за статья/.test(t)) {
      return { kind: "browserSummarize", params: { phrase: text }, reply: "Читаю страницу и пересказываю" };
    }
    // чтение страницы вслух
    if (/прочитай (страницу|статью|сайт) вслух|зачитай (страницу|статью)/.test(t)) {
      return { kind: "browserReadAloud", params: {}, reply: "Читаю страницу вслух" };
    }
    // что на странице / прочитай страницу
    if (/^(что|какая информация)\s*(на странице|в браузере|на сайте)|прочитай\s+(страницу|сайт)|что написано на странице/.test(t)) {
      return { kind: "browserReadPage", params: {}, reply: "Читаю страницу" };
    }
    // полный экран видео: «разверни видео», «во весь экран», «на весь экран»,
    // просто «весь экран» — STT слышит по-разному: «сделаем весь экран»,
    // «открой видео весь экран» (раньше такое уходило в LLM → Win+↑ → снап,
    // или в openApp → «VideoLAN Website»)
    if (/разверни (видео|ролик|фильм)|весь экран|полный экран/.test(t)
        && !/выйди|верни|убери|закрой|сверни/.test(t)) {
      return { kind: "browserPressKey", params: { key: "fullscreen" }, reply: "Разворачиваю видео" };
    }
    // «выйти из полноэкранного режима» — «полного» не ловит, добавлены варианты
    if (/выйди?[а-яё]* (из )?(полного|полноэкранн\w*)|верни (экран|как было|обратно)|убери (полный|весь) экран|сверни видео/.test(t)) {
      return { kind: "browserPressKey", params: { key: "esc" }, reply: "Возвращаю окно" };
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
      return { kind: "browserPressKey", params: { key: "m" }, reply: "Переключаю звук видео" };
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
      return { kind: "browserType", params: { text: rest, submit }, reply: "Ввожу текст" };
    }
    // «что там по теме …» — не перехватываем, остаётся поиском
    return null;
  },

  tools: [
    { sig: "browserOpen {url}", desc: "открыть URL в НОВОЙ вкладке Firefox и переключиться на неё. Ссылку передавай полной (https://…)" },
    { sig: "browserTabs {}", desc: "список открытых вкладок Firefox (номер, заголовок, адрес) — вызови перед закрытием/переключением по номеру" },
    { sig: "browserCloseTab {index?, query?}", desc: "закрыть вкладку: по номеру из browserTabs ИЛИ по подстроке названия/адреса (query=\"youtube\")", dangerous: true },
    { sig: "browserSwitchTab {index?, query?}", desc: "переключиться на вкладку: по номеру ИЛИ по подстроке названия/адреса (query=\"youtube\")" },
    { sig: "browserReadPage {index?}", desc: "текст страницы из Firefox (заголовок, адрес, текст). Вопросы о содержимом открытой страницы — сначала читай эту вкладку" },
    { sig: "browserType {text, submit?}", desc: "ввести текст в поле в фокусе активной вкладки Firefox; submit=true — нажать Enter после ввода (отправить в чат/поиск). Поле должно быть в фокусе — сначала попроси пользователя кликнуть в него" },
    { sig: "browserPressKey {key}", desc: "клавиша в активную вкладку Firefox: fullscreen — развернуть видео во весь экран, esc — выйти из полного экрана, k — пауза/продолжить видео, m — включить/выключить звук видео, left/right — перемотка. Используй для управления видео на YouTube и других плеерах" },
    { sig: "browserVideo {play}", desc: "включить воспроизведение (play=true) или поставить на паузу (play=false) видео в АКТИВНОЙ вкладке Firefox — умнее клавиши: не меняет состояние, если оно уже нужное. Для «воспроизведи»/«пауза» используй этот инструмент" },
    { sig: "browserCloseBrowser {}", desc: "закрыть Firefox целиком (только если АРТУС его запускал)", dangerous: true },
  ],
  kinds: [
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
          ctx.reply(`Открыла вкладку: ${title}`, "ok", "Открыла вкладку");
          return true;
        }
        case "browserTabs": {
          ctx.typing(true);
          const tabs = await invoke<{ index: number; title: string; url: string }[]>("browser_tabs");
          if (!tabs.length) {
            ctx.reply("В Firefox нет открытых вкладок.", "");
          } else {
            ctx.addMsg(
              "artus",
              `Вкладки Firefox:\n${tabs.map((x) => `${x.index}. ${x.title || x.url}`).join("\n")}`,
              "ok",
            );
            ctx.reply("", "ok", `Вкладок: ${tabs.length}`);
          }
          return true;
        }
        case "browserCloseTab": {
          const index = Number(intent.params.index ?? intent.params.tabIndex ?? 1);
          ctx.typing(true);
          const msg = await invoke<string>("browser_close_tab", { index });
          ctx.reply(msg, "ok", "Вкладку закрыла");
          return true;
        }
        case "browserSwitchTab": {
          const index = Number(intent.params.index ?? intent.params.tabIndex ?? 0);
          const query = String(intent.params.query ?? "").trim();
          if ((!index || index < 1) && !query) {
            ctx.reply("На какую вкладку переключиться? Скажите «какие вкладки» — покажу список.", "error");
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
                `Такой вкладки не было — открыла новую: ${title}`,
                "ok",
                "Открыла новую вкладку",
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
            ctx.reply("", "ok", spoken || "Страница пустая");
          } else {
            ctx.reply("", "ok", `Прочитала «${page.title || page.url}»`);
          }
          return true;
        }
        case "browserSummarize": {
          ctx.typing(true);
          const page = await invoke<PageData>("browser_read_page", { limit: 6000 });
          if (!page.text.trim()) {
            ctx.reply("На странице нет текста (картинки или пустая вкладка).", "");
            return true;
          }
          const summary = await summarize(page.text, String(intent.params.phrase ?? "перескажи статью"));
          ctx.addMsg("artus", `Пересказ «${page.title || page.url}»:\n\n${summary}`, "ok");
          ctx.reply("", "ok", summary.length > 200 ? "Пересказ в чате" : summary);
          return true;
        }
        case "browserType": {
          const text = String(intent.params.text ?? "").trim();
          if (!text) {
            ctx.reply("Что именно ввести на странице?", "error");
            return true;
          }
          ctx.typing(true);
          const submit = intent.params.submit === true;
          const msg = await invoke<string>("browser_type", { text, submit });
          ctx.reply(msg, "ok", submit ? "Отправила" : "Ввела текст");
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
                ctx.logChat("artus", `фокус: ${title}`, true, "focus");
              })
              .catch((e) => {
                ctx.logChat("artus", `фокус не удался: ${e}`, false, "focus-fail");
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
              ctx.reply("Переключаю полноэкранный режим", "ok", "Выполняю");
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
              ctx.reply(`Нажала «${ch}»`, "ok");
              return true;
            }
            throw e;
          }
          return true;
        }
        case "browserCloseBrowser": {
          ctx.typing(true);
          const msg = await invoke<string>("browser_close_browser");
          ctx.reply(msg, "ok", "Закрыла браузер");
          return true;
        }
        default:
          return false;
      }
    } catch (e) {
      const raw = String(e);
      let msg = raw;
      if (/Firefox не найден/.test(raw)) {
        msg = "Firefox не установлен. Установите его с mozilla.org — после этого я смогу открывать вкладки и читать страницы.";
      } else if (/отладочный порт/.test(raw)) {
        msg = "Firefox не дал отладочный порт. Закройте Firefox полностью и попросите снова — я запущу его сама.";
      } else if (/нет поля в фокусе|no-focus/.test(raw)) {
        msg = "Кликните в поле ввода на странице (курсор должен мигать) — и повторите команду.";
      }
      ctx.reply(msg, "error");
      return true;
    } finally {
      ctx.typing(false);
    }
  },
};

registerSkill(skill);
