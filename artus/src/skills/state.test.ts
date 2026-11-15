/**
 * State-тесты: ветки, зависящие от состояния (localStorage, очередь, бэкенд).
 * Три направления:
 *   1. userCommands/chains — подложенные команды в localStorage;
 *   2. musiclib/ytplay — очередь/lastPlay через тестовые сеттеры;
 *   3. exec-тесты с моком invoke — поведение и ошибочные пути (chains,
 *      musicNext, sysDisk).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// tts.ts при загрузке модуля спрашивает метку окна у Tauri — в тестах главное окно
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

// invoke перехватывается целиком: Rust не вызывается, тест сам отвечает за бэкенд
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invokeMock(...a),
}));

import type { SkillContext } from "./types";
import type { Settings } from "../settings";
import type { Intent } from "../brain";
import { skill as userCommands, stepToIntent } from "./userCommands";
import { skill as chains } from "./chains";
import { skill as musiclib, setQueueForTest } from "./musiclib";
import { skill as ytplay, setLastPlayForTest } from "./ytplay";
import { skill as sysmon } from "./sysmon";
import { skill as mail } from "./mail";
import { skill as streams, resetStreamsCacheForTest } from "./streams";
import { skill as maint, setPollDelayForTest } from "./maint";

const KEY = "artus.userCommands";

/** Команда пользователя в формате стораджа. */
function cmd(name: string, phrases: string[], actions: { action: string; args?: Record<string, unknown> }[], startup = false) {
  return { name, phrases, steps: actions.map((a) => ({ action: a.action, args: a.args ?? {} })), startup, created: 1 };
}

/** Тестовый двойник SkillContext: собирает всё, что скилл сказал/спросил. */
function makeCtx(opts: { confirm?: boolean; failRun?: boolean } = {}): SkillContext & {
  replies: string[];
  spoken: string[];
  msgs: string[];
  runCalls: Intent[];
  askCount: number;
  logs: string[];
  offeredLabels: string[];
  offeredIntents: Intent[];
} {
  const s = {
    replies: [] as string[],
    spoken: [] as string[],
    msgs: [] as string[],
    runCalls: [] as Intent[],
    askCount: 0,
    logs: [] as string[],
    offeredLabels: [] as string[],
    offeredIntents: [] as Intent[],
  };
  return {
    replies: s.replies,
    spoken: s.spoken,
    msgs: s.msgs,
    runCalls: s.runCalls,
    // askCount — число: без getter тест увидит замороженный ноль вместо счётчика
    get askCount() { return s.askCount; },
    logs: s.logs,
    offeredLabels: s.offeredLabels,
    offeredIntents: s.offeredIntents,
    // третий аргумент reply() — озвучка: mailUnread кладёт список в неё при пустом тексте
    reply(text: string, _cls?: string, spoken?: string) {
      s.replies.push(text);
      if (spoken) s.spoken.push(spoken);
    },
    addMsg(_role: "user" | "artus", text: string) { s.msgs.push(text); return document.createElement("div"); },
    typing() {},
    async askConfirm() { s.askCount++; return opts.confirm ?? true; },
    async runIntent(intent: Intent) {
      s.runCalls.push(intent);
      if (opts.failRun) throw new Error("бэкенд недоступен");
    },
    logChat(_kind: "user" | "artus", text: string) { s.logs.push(text); },
    offerOptions(labels: string[], intents: Intent[]) {
      // push, а не присваивание: наружу торчит ссылка на исходный массив
      s.offeredLabels.push(...labels);
      s.offeredIntents.push(...intents);
    },
    settings: {} as Settings,
  };
}

function match(sk: typeof userCommands, text: string): Intent | null {
  return sk.match?.(text) ?? null;
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  setQueueForTest([]);
  setLastPlayForTest(null);
  resetStreamsCacheForTest();
});

// ── 1. userCommands: localStorage ────────────────────────────────────────────

describe("userCommands — триггеры из localStorage", () => {
  beforeEach(() => {
    localStorage.setItem(KEY, JSON.stringify([
      cmd("кофе", ["кофе"], [{ action: "openApp", args: { name: "firefox" } }]),
      cmd("работа", ["начать работу"], [{ action: "openApp", args: { name: "notepad" } }, { action: "weather", args: {} }]),
    ]));
  });

  it("точный триггер срабатывает и разворачивается в chain", () => {
    const i = match(userCommands, "кофе");
    expect(i?.kind).toBe("chain");
    expect(i?.params.label).toBe("кофе");
    expect(i?.steps).toHaveLength(1);
  });

  it("опечатка в триггере ловится нечётко («начать роботу»)", () => {
    expect(match(userCommands, "начать роботу")?.kind).toBe("chain");
  });

  it("многословный триггер ловится подстрокой («пора начать работу сегодня»)", () => {
    expect(match(userCommands, "пора начать работу сегодня")?.params.label).toBe("работа");
  });

  it("нет такой команды → null (системные скиллы продолжают работать)", () => {
    expect(match(userCommands, "выполни команду чая")).toBeNull();
  });

  it("«выполни команду X» по имени → chain с шагами", () => {
    const i = match(userCommands, "выполни команду работа");
    expect(i?.kind).toBe("chain");
    expect(i?.steps).toHaveLength(2);
  });

  it("удаление команды: deleteCommand убирает триггер", () => {
    // через match → delCommand, затем exec был бы в реальности; здесь — прямой API
    const i = match(userCommands, "удали команду кофе");
    expect(i?.kind).toBe("delCommand");
    // эмулируем exec удаления тем же API, что использует exec
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as { name: string }[];
    localStorage.setItem(KEY, JSON.stringify(list.filter((c) => c.name !== "кофе")));
    expect(match(userCommands, "кофе")).toBeNull();
    expect(match(userCommands, "начать работу")).not.toBeNull();
  });

  it("шаг с неизвестным действием отфильтровывается из цепочки", () => {
    const i = stepToIntent({ action: "нет-такого-навыка", args: {} }, "тест");
    expect(i).toBeNull();
    const ok = stepToIntent({ action: "openApp", args: { name: "calc" } }, "тест");
    expect(ok?.kind).toBe("openApp");
  });
});

describe("userCommands — exec: сохранение и список", () => {
  it("saveCommand без деталей → честная ошибка, стор не тронут", async () => {
    const ctx = makeCtx();
    await userCommands.exec?.({ kind: "saveCommand", params: { name: "пустая" }, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("Не хватает деталей");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("saveCommand валидная → пишет в стор, «мои команды» её видит", async () => {
    const ctx = makeCtx();
    // params приходят из LLM как JSON: массивы кастуем так же, как реальный вызов
    await userCommands.exec?.({
      kind: "saveCommand",
      params: {
        name: "работа",
        phrases: ["начать работу"],
        actions: [{ action: "openApp", args: { name: "notepad" } }],
      },
      reply: "",
    } as unknown as Intent, ctx);
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    expect(saved).toHaveLength(1);
    expect(match(userCommands, "начать работу")).not.toBeNull();
  });
});

// ── 2. musiclib / ytplay: очередь и lastPlay ────────────────────────────────

describe("musiclib — очередь (setQueueForTest)", () => {
  const tracks = [
    { title: "песня один", artist: "А", file: "C:/m/1.mp3" },
    { title: "песня два", artist: "Б", file: "C:/m/2.mp3" },
  ];

  it("пустая очередь: «следующий трек» не матчится (уже проверено в match)", () => {
    expect(match(musiclib, "следующий трек")).toBeNull();
  });

  it("с очередью «следующий трек» → musicNext, invoke открывает следующий файл", async () => {
    setQueueForTest(tracks, 0);
    expect(match(musiclib, "следующий трек")?.kind).toBe("musicNext");
    const ctx = makeCtx();
    await musiclib.exec?.({ kind: "musicNext", params: {}, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith("open_path", { path: "C:/m/2.mp3" });
    expect(ctx.replies[0]).toContain("песня два");
  });

  it("конец очереди: честное «это был последний», open_path НЕ вызывается", async () => {
    setQueueForTest(tracks, 1);
    const ctx = makeCtx();
    await musiclib.exec?.({ kind: "musicNext", params: {}, reply: "" }, ctx);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(ctx.replies[0]).toContain("последний");
  });

  it("open_path упал → ошибка пользователю, путь файла — в журнал", async () => {
    setQueueForTest(tracks, 0);
    invokeMock.mockRejectedValueOnce("отказано в доступе");
    const ctx = makeCtx();
    await musiclib.exec?.({ kind: "musicNext", params: {}, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("Не смог открыть");
    expect(ctx.logs[0]).toContain("2.mp3"); // путь — в журнал, не вслух
  });
});

describe("ytplay — lastPlay (setLastPlayForTest)", () => {
  it("без контекста «дальше» → null", () => {
    expect(match(ytplay, "дальше")).toBeNull();
  });
});

// ── 3. chains / sysmon: exec-тесты (мок invoke + двойник ctx) ────────────────

describe("chains — exec: шаги, подтверждения, остановка", () => {
  const step = (kind: string): Intent => ({ kind: kind as Intent["kind"], params: {}, reply: "" });

  it("пустая цепочка → false (не наш случай)", async () => {
    const ctx = makeCtx();
    expect(await chains.exec?.({ kind: "chain", params: {}, reply: "" }, ctx)).toBe(false);
  });

  it("шаги исполняются по порядку через runIntent", async () => {
    const ctx = makeCtx();
    await chains.exec?.({ kind: "chain", params: { label: "работа" }, steps: [step("openApp"), step("weather")], reply: "" }, ctx);
    expect(ctx.runCalls.map((s) => s.kind)).toEqual(["openApp", "weather"]);
    expect(ctx.replies[0]).toContain("работа");
    expect(ctx.msgs.some((msg) => msg.includes("Шаг 2 из 2"))).toBe(true);
  });

  it("ошибка шага останавливает цепочку с честным сообщением", async () => {
    const ctx = makeCtx({ failRun: true });
    await chains.exec?.({ kind: "chain", params: {}, steps: [step("openApp"), step("weather")], reply: "" }, ctx);
    expect(ctx.runCalls).toHaveLength(1); // второй не запускался
    expect(ctx.replies.some((r) => r.includes("Остановился на шаге 1"))).toBe(true);
  });
});

describe("sysmon — exec: диски через мок бэкенда", () => {
  it("sys_disk вернул данные → ответ с дисками и процентом", async () => {
    invokeMock.mockResolvedValueOnce([{ drive: "C:", total_gb: 100, free_gb: 25 }]);
    const ctx = makeCtx();
    await sysmon.exec?.({ kind: "sysDisk", params: {}, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith("sys_disk");
    expect(ctx.replies[0]).toContain("C:");
    expect(ctx.replies[0]).toContain("25");
    expect(ctx.replies[0]).toContain("75%"); // (1-25/100)*100
  });

  it("sys_disk упал → «Не смог узнать состояние дисков»", async () => {
    invokeMock.mockRejectedValueOnce("WMI недоступен");
    const ctx = makeCtx();
    await sysmon.exec?.({ kind: "sysDisk", params: {}, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("Не смог узнать");
  });
});

// ── mail (этап 23): cfg-guard, чтение, подтверждение отправки ────────────────

describe("mail — exec", () => {
  it("не настроена → подсказка про ⚙, invoke НЕ вызывается", async () => {
    const ctx = makeCtx();
    await mail.exec?.({ kind: "mailUnread", params: {}, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("не настроена");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("mailUnread: invoke с конфигом, ответ содержит отправителя и тему", async () => {
    const ctx = makeCtx();
    ctx.settings = { mailHost: "imap.yandex.ru", mailPort: 993, mailUser: "me@yandex.ru" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("mailPass", "app-pass-123");
    // разводка по имени команды: speak() в mailUnread тоже дёргает invoke,
    // поэтому цепочки Once здесь ненадёжны — только mockImplementation
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "mail_unread") {
        return [{ from: "Анна <anna@x.ru>", subject: "Отчёт", date: "", preview: "Привет" }];
      }
      return null; // secret_set, tts и прочее
    });
    await mail.exec?.({ kind: "mailUnread", params: {}, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith(
      "mail_unread",
      expect.objectContaining({ host: "imap.yandex.ru", user: "me@yandex.ru", pass: "app-pass-123" }),
    );
    // список — в чат (addMsg) и в озвучку (3-й аргумент reply)
    expect(ctx.msgs.join(" ")).toContain("Анна");
    expect(ctx.spoken.join(" ")).toContain("Анна");
    // пароль не утекает в журнал
    expect(ctx.logs.join(" ")).not.toContain("app-pass-123");
  });

  it("mailUnread: пусто → «Непрочитанных писем нет»", async () => {
    const ctx = makeCtx();
    ctx.settings = { mailHost: "h", mailPort: 993, mailUser: "u" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("mailPass", "p");
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "mail_unread" ? [] : null));
    await mail.exec?.({ kind: "mailUnread", params: {}, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("Непрочитанных писем нет");
  });

  it("mailSend: пользователь отказал → ничего не отправлено, log declined", async () => {
    const ctx = makeCtx({ confirm: false });
    ctx.settings = { mailHost: "h", mailPort: 993, mailUser: "u" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("mailPass", "p");
    await mail.exec?.({ kind: "mailSend", params: { to: "boss@x.ru", subject: "Отчёт", body: "текст" }, reply: "" } as unknown as Intent, ctx);
    expect(ctx.askCount).toBe(1);
    // setSecret сам дёргает invoke (secret_set) — проверяем, что mail_send НЕ был
    expect(invokeMock).not.toHaveBeenCalledWith("mail_send", expect.anything());
    expect(ctx.logs.join(" ")).toContain("отменена");
  });

  it("mailSend: подтверждено → invoke mail_send с точными аргументами", async () => {
    const ctx = makeCtx({ confirm: true });
    ctx.settings = { mailHost: "h", mailPort: 465, mailUser: "u" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("mailPass", "p");
    await mail.exec?.({ kind: "mailSend", params: { to: "boss@x.ru", subject: "Отчёт", body: "текст" }, reply: "" } as unknown as Intent, ctx);
    expect(ctx.askCount).toBe(1);
    expect(invokeMock).toHaveBeenCalledWith(
      "mail_send",
      expect.objectContaining({ host: "h", port: 465, to: "boss@x.ru", subject: "Отчёт", body: "текст", pass: "p" }),
    );
    expect(ctx.replies.join(" ")).toContain("отправлено");
  });

  it("mailSend без @ в адресе → ошибка валидации до подтверждения", async () => {
    const ctx = makeCtx();
    ctx.settings = { mailHost: "h", mailPort: 993, mailUser: "u" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("mailPass", "p");
    await mail.exec?.({ kind: "mailSend", params: { to: "boss-x.ru", subject: "", body: "" }, reply: "" } as unknown as Intent, ctx);
    expect(ctx.askCount).toBe(0);
    expect(ctx.replies[0]).toContain("@");
  });
});

// ── streams (этап 36): cfg-guard, twitch/youtube через мок invoke ────────────

describe("streams — exec", () => {
  it("нет каналов → подсказка про ⚙, invoke НЕ вызывается", async () => {
    const ctx = makeCtx();
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("Список каналов пуст");
    expect(invokeMock).not.toHaveBeenCalledWith("twitch_streams", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("youtube_live", expect.anything());
  });

  it("twitch: каналы в настройках + секреты → invoke с логинами, озвучка игры", async () => {
    const ctx = makeCtx();
    ctx.settings = { streamsTwitch: "papich, bratishkinoff", streamsYoutube: "" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("twitchClientId", "cid");
    await setSecret("twitchSecret", "sec");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_streams") {
        return [{
          platform: "twitch", channel: "Papich", title: "Ранкед", game: "Dota 2", viewers: 12000, url: "",
        }];
      }
      return null;
    });
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith("twitch_streams", expect.objectContaining({
      clientId: "cid", clientSecret: "sec",
    }));
    // chat содержит канал и игру; озвучка — тоже
    const all = [...ctx.msgs, ...ctx.spoken].join(" ");
    expect(all).toContain("Papich");
    expect(all).toContain("Dota 2");
    expect(all).toContain("12000");
  });

  it("youtube: каналы → youtube_live, Twitch без секретов не мешает youtube-запросу", async () => {
    const ctx = makeCtx();
    ctx.settings = { streamsTwitch: "", streamsYoutube: "@moya" } as Settings;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "youtube_live") {
        return [{ platform: "youtube", channel: "Мой канал", title: "Стрим!", game: "", viewers: 0, url: "" }];
      }
      return null;
    });
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith("youtube_live", { channels: ["@moya"] });
    expect(ctx.msgs.join(" ")).toContain("Стрим!");
  });

  it("обе платформы настроены, twitch упал → youtube-результат всё равно показывается", async () => {
    const ctx = makeCtx();
    ctx.settings = { streamsTwitch: "papich", streamsYoutube: "@moya" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("twitchClientId", "cid");
    await setSecret("twitchSecret", "sec");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_streams") throw new Error("сеть недоступна");
      if (cmd === "youtube_live") {
        return [{ platform: "youtube", channel: "Мой канал", title: "Стрим!", game: "", viewers: 0, url: "" }];
      }
      return null;
    });
    await streams.exec?.({ kind: "streamsWho", params: {}, reply: "" }, ctx);
    // youtube отработал — ответ не ошибка
    expect(ctx.msgs.join(" ")).toContain("Стрим!");
    expect(ctx.replies[0]).not.toContain("сеть недоступна");
  });

  it("стримит ли X → streamsCheck через twitch_streams по одному логину", async () => {
    const ctx = makeCtx();
    ctx.settings = { streamsTwitch: "papich", streamsYoutube: "" } as Settings;
    const { setSecret } = await import("../secrets");
    await setSecret("twitchClientId", "cid");
    await setSecret("twitchSecret", "sec");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_streams") return []; // не в эфире
      return null;
    });
    await streams.exec?.({ kind: "streamsCheck", params: { name: "papich" }, reply: "" }, ctx);
    expect(invokeMock).toHaveBeenCalledWith("twitch_streams", expect.objectContaining({ logins: ["papich"] }));
    expect(ctx.replies[0]).toContain("не в эфире");
  });
});


// ── twitchPick (этап 38): кандидаты каналов → окно выбора ───────────────────

describe("twitchPick — кандидаты каналов", () => {
  function makeTwitchCtx(): ReturnType<typeof makeCtx> & { offeredLabels: string[]; offeredIntents: Intent[] } {
    const ctx = makeCtx() as ReturnType<typeof makeCtx> & { offeredLabels: string[]; offeredIntents: Intent[] };
    return ctx;
  }

  it("несколько кандидатов → offerOptions со списком логинов, twitch_play НЕ вызывается", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_search_candidates") {
        return [
          // ни один не совпадает с запросом «samoylov» по norm_login —
          // иначе (точное совпадение) по дизайну играем сразу без списка
          { login: "samoylovtv", name: "SamoylovTV", live: false, viewers: 0 },
          { login: "samoylov_live", name: "samoylov_live", live: true, viewers: 10 },
          { login: "samoylov123", name: "Samoylov123", live: false, viewers: 0 },
        ];
      }
      return null;
    });
    const ctx = makeTwitchCtx();
    const handled = await ytplay.exec?.({ kind: "twitchPick", params: { query: "samoylov" }, reply: "" }, ctx);
    expect(handled).toBe(true);
    expect(ctx.offeredLabels).toEqual(["samoylovtv", "samoylov_live", "samoylov123"]);
    expect(ctx.offeredIntents[0].kind).toBe("twitchPick");
    // интент варианта несёт ЛОГИН конкретного кандидата — выбор «1» играет его
    expect(ctx.offeredIntents[0].params.query).toBe("samoylovtv");
    expect(invokeMock.mock.calls.some((c) => c[0] === "twitch_play")).toBe(false);
  });

  it("точное совпадение без учёта «_» → играем сразу, список не показываем", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "twitch_search_candidates") {
        return [
          { login: "samoylov", name: "Samoylov", live: false, viewers: 0 },
          { login: "samoylov___", name: "samoylov___", live: true, viewers: 5 },
        ];
      }
      return null;
    });
    const ctx = makeTwitchCtx();
    await ytplay.exec?.({ kind: "twitchPick", params: { query: "samoylov_" }, reply: "" }, ctx);
    // norm_login: «samoylov_» == «samoylov___» — точное совпадение, играем
    expect(ctx.offeredIntents.length).toBe(0);
    expect(invokeMock.mock.calls.some((c) => c[0] === "twitch_play")).toBe(true);
  });

  it("пустой ответ → честная ошибка, вариантов нет", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "twitch_search_candidates" ? [] : null));
    const ctx = makeTwitchCtx();
    await ytplay.exec?.({ kind: "twitchPick", params: { query: "nonexistent" }, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("не нашёл");
    expect(ctx.offeredIntents.length).toBe(0);
  });
});

// ── siteClose: «закрой вкладку твич/ютуб / канал X на твиче» ─────────────────

describe("siteClose — закрытие вкладок Twitch/YouTube", () => {
  const TABS = [
    { index: 1, title: "Reccrent - Twitch", url: "https://www.twitch.tv/samoylov___" },
    { index: 2, title: "Arven93 - Twitch", url: "https://www.twitch.tv/arven93" },
    { index: 3, title: "Прогноз погоды — YouTube", url: "https://www.youtube.com/watch?v=abc123" },
    { index: 4, title: "Новости", url: "https://news.ru" },
  ];

  it("одна вкладка Twitch без имени — закрывается сразу, без окна выбора", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? [TABS[0], TABS[3]] : null));
    const ctx = makeCtx();
    const handled = await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch" }, reply: "" }, ctx);
    expect(handled).toBe(true);
    expect(ctx.offeredIntents.length).toBe(0);
    expect(invokeMock.mock.calls.some((c) => c[0] === "browser_close_tab" && (c[1] as { query?: string })?.query === TABS[0].url)).toBe(true);
    expect(ctx.replies[0]).toContain("закрыла");
  });

  it("несколько вкладок Twitch без имени — окно выбора, ничего не закрывается", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch" }, reply: "" }, ctx);
    expect(ctx.offeredLabels).toEqual([TABS[0].title, TABS[1].title]);
    expect(ctx.offeredIntents.map((i) => i.params.url)).toEqual([TABS[0].url, TABS[1].url]);
    expect(ctx.offeredIntents.every((i) => i.kind === "siteClose" && i.params.site === "Twitch")).toBe(true);
    expect(invokeMock.mock.calls.some((c) => c[0] === "browser_close_tab")).toBe(false);
  });

  it("«закрой все вкладки твича» (all) — закрывает все вкладки Twitch и только их", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch", all: true }, reply: "" }, ctx);
    const closed = invokeMock.mock.calls.filter((c) => c[0] === "browser_close_tab").map((c) => (c[1] as { query?: string })?.query);
    expect(closed).toEqual([TABS[0].url, TABS[1].url]);
    expect(ctx.replies[0]).toContain("2");
  });

  it("канал с «_» матчится без учёта подчёркиваний (samoylov → samoylov___)", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch", channel: "samoylov" }, reply: "" }, ctx);
    const closed = invokeMock.mock.calls.filter((c) => c[0] === "browser_close_tab").map((c) => (c[1] as { query?: string })?.query);
    expect(closed).toEqual([TABS[0].url]);
    expect(ctx.replies[0]).toContain("samoylov");
  });

  it("YouTube: канал по кириллице в заголовке вкладки (raw)", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "YouTube", channel: "pogoda", raw: "погоды" }, reply: "" }, ctx);
    const closed = invokeMock.mock.calls.filter((c) => c[0] === "browser_close_tab").map((c) => (c[1] as { query?: string })?.query);
    expect(closed).toEqual([TABS[2].url]);
  });

  it("YouTube: канал по сегменту адреса (@handle)", async () => {
    const tabs = [{ index: 1, title: "Видео", url: "https://www.youtube.com/@samoylov/videos" }];
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? tabs : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "YouTube", channel: "samoylov" }, reply: "" }, ctx);
    const closed = invokeMock.mock.calls.filter((c) => c[0] === "browser_close_tab").map((c) => (c[1] as { query?: string })?.query);
    expect(closed).toEqual([tabs[0].url]);
  });

  it("канал не открыт — честный ответ, ничего не закрывается", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch", channel: "nonexistent" }, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("не открыт");
    expect(invokeMock.mock.calls.some((c) => c[0] === "browser_close_tab")).toBe(false);
  });

  it("нет вкладок сайта — сообщение без ошибки и без закрытий", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? [TABS[3]] : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch" }, reply: "" }, ctx);
    expect(ctx.replies[0]).toContain("нет");
    expect(invokeMock.mock.calls.some((c) => c[0] === "browser_close_tab")).toBe(false);
  });

  it("выбор из окна (url) — закрывается именно выбранная вкладка", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "browser_tabs" ? TABS : null));
    const ctx = makeCtx();
    await ytplay.exec?.({ kind: "siteClose", params: { site: "Twitch", url: TABS[1].url }, reply: "" }, ctx);
    const closed = invokeMock.mock.calls.filter((c) => c[0] === "browser_close_tab").map((c) => (c[1] as { query?: string })?.query);
    expect(closed).toEqual([TABS[1].url]);
  });
});

// ── maint (этап 39): exec-ветки с моком invoke ───────────────────────────────
describe("maint exec — обслуживание и удаление (этап 39)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setPollDelayForTest(1);
  });

  const intent = (params: Record<string, unknown>, kind = "runShell") => ({ kind, params, reply: "" } as Intent);

  it("disk_scan: запуск + итог в чат, журнал полон (maint:run и maint:done)", async () => {
    let polls = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_run") return { token: "t1", mode: "async" };
      if (cmd === "maint_status") {
        polls++;
        if (polls < 2) return { running: true, done: false, ok: false, exit: 0, output: "", marker: "", elapsed_sec: 5, op: "disk_scan" };
        return { running: false, done: true, ok: true, exit: 0, output: "Ошибок не найдено", marker: "", elapsed_sec: 120, op: "disk_scan" };
      }
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx();
    await maint.exec?.(intent({ op: "disk_scan", drive: "C" }), ctx);
    expect(ctx.replies[0]).toContain("проверку");
    const run = invokeMock.mock.calls.find((c) => c[0] === "maint_run");
    expect((run?.[1] as { op?: string; drive?: string })).toMatchObject({ op: "disk_scan", drive: "C" });
    await vi.waitFor(() => expect(ctx.replies.length).toBe(2));
    // вердикт вместо «готово»: «Ошибок не найдено» распознан как чистый диск
    expect(ctx.replies[1]).toContain("диск C в норме");
    expect(ctx.spoken[1]).toContain("диск в норме");
    expect(ctx.logs.length).toBeGreaterThanOrEqual(2); // запуск + итог: тишина в журнале = баг
  });

  it("disk_fix: сначала скан; ошибок нет — «чинить нечего», фикс не запускается", async () => {
    const ops: string[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string; token?: string }) => {
      if (cmd === "maint_run") { ops.push(args?.op ?? "?"); return { token: "sc", mode: "async" }; }
      if (cmd === "maint_status") return {
        running: false, done: true, ok: true, exit: 0, marker: "", elapsed_sec: 20, op: "disk_scan",
        output: "Windows has scanned the file system and found no problems.",
      };
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: false });
    await maint.exec?.(intent({ op: "disk_fix", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(3));
    expect(ctx.replies[0]).toContain("Сначала проверю");
    expect(ctx.replies[1]).toContain("диск C в норме"); // вердикт скана
    expect(ctx.replies[2]).toContain("чинить нечего");
    expect(ops).toEqual(["disk_scan"]); // исправление без подтверждённых ошибок не запускается
    expect(ctx.askCount).toBe(0);
  });

  it("disk_fix: скан нашёл ошибки → вопрос → «нет» — фикс не запускается", async () => {
    const ops: string[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string; token?: string }) => {
      if (cmd === "maint_run") { ops.push(args?.op ?? "?"); return { token: "sc", mode: "async" }; }
      if (cmd === "maint_status") return {
        running: false, done: true, ok: true, exit: 3, marker: "", elapsed_sec: 30, op: "disk_scan",
        output: "Errors found in file system.\nRun CHKDSK with the /F (fix) option.",
      };
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: false });
    await maint.exec?.(intent({ op: "disk_fix", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ctx.askCount).toBe(1)); // вопрос «устранить?»
    expect(ctx.replies.some((r) => r.includes("есть ошибки"))).toBe(true);
    await vi.waitFor(() => expect(ops).toEqual(["disk_scan"]));
  });

  it("disk_fix: UAC отклонён на предварительном скане — вежливая ошибка, фикс не запускается", async () => {
    const ops: string[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string }) => {
      if (cmd === "maint_run") { ops.push(args?.op ?? "?"); return { token: "sc", mode: "async" }; }
      if (cmd === "maint_status") return { running: false, done: true, ok: false, exit: -2, output: "", marker: "uac_declined", elapsed_sec: 3, op: "disk_scan" };
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ op: "disk_fix", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(2));
    expect(ctx.replies[1]).toContain("прав Windows отклонён");
    expect(ops).toEqual(["disk_scan"]);
  });

  it("неизвестный op — честная ошибка без вызова бэкенда", async () => {
    invokeMock.mockImplementation(async (cmd: string) => { throw new Error("unexpected " + cmd); });
    const ctx = makeCtx();
    await maint.exec?.(intent({ op: "format_c", drive: "C" }), ctx);
    expect(ctx.replies[0]).toContain("не знаю");
    expect(invokeMock.mock.calls.length).toBe(0);
    expect(ctx.logs.some((l) => l.includes("maint:badop") || l.includes("неизвестная операция"))).toBe(true);
  });

  it("uninstall: несколько кандидатов — offerOptions, без подтверждений и удалений", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_apps_installed") return [
        { name: "Скайп 8", kind: "exe", key: "k1", ustr: "C:/uninst/u1.exe", qstr: "", machine: false, blocked: false },
        { name: "Скайп Бизнес", kind: "msi", key: "{AAA}", ustr: "MsiExec.exe /I{AAA}", qstr: "", machine: true, blocked: false },
      ];
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ name: "скайп" }, "uninstallApp"), ctx);
    expect(ctx.offeredLabels.length).toBe(2);
    expect(ctx.offeredIntents[0].params.key).toBe("k1");
    expect(ctx.askCount).toBe(0);
    expect(invokeMock.mock.calls.some((c) => c[0] === "maint_uninstall")).toBe(false);
  });

  it("uninstall: один MSI — confirm → тихое удаление → итог с кодом выхода", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_apps_installed") return [
        { name: "ТестПрог", kind: "msi", key: "{AC76BA86-0000-0000-0000-000000000000}", ustr: "MsiExec.exe /I{AC76BA86-0000-0000-0000-000000000000}", qstr: "", machine: true, blocked: false },
      ];
      if (cmd === "maint_uninstall") return { token: "t3", mode: "quiet" };
      if (cmd === "maint_status") return { running: false, done: true, ok: true, exit: 0, output: "", marker: "", elapsed_sec: 30, op: "uninstall" };
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ name: "тестпрог" }, "uninstallApp"), ctx);
    const call = invokeMock.mock.calls.find((c) => c[0] === "maint_uninstall");
    expect(call?.[1]).toMatchObject({ kind: "msi", mode: "quiet", name: "ТестПрог" });
    expect(ctx.replies[0]).toContain("Удаляю");
    await vi.waitFor(() => expect(ctx.replies.length).toBe(2));
    expect(ctx.replies[1]).toContain("готово");
  });

  it("uninstall: системный компонент — отказ без удаления", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_apps_installed") return [{ name: "Microsoft Edge", kind: "exe", key: "k", ustr: "x", qstr: "", machine: true, blocked: true }];
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ name: "microsoft edge" }, "uninstallApp"), ctx);
    expect(ctx.replies[0]).toContain("системный компонент");
    expect(invokeMock.mock.calls.some((c) => c[0] === "maint_uninstall")).toBe(false);
  });

  it("uninstall: ключ из LLM-аргументов не подтверждается поиском — отказ (prompt injection)", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_apps_installed") return [];
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ name: "калкулатор", key: "injected" }, "uninstallApp"), ctx);
    expect(ctx.replies[0]).toContain("не найдена в списке");
    expect(invokeMock.mock.calls.some((c) => c[0] === "maint_uninstall")).toBe(false);
  });

  it("uninstall: не найдена — предложение открыть список программ Windows", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_apps_installed") return [];
      if (cmd === "maint_open_apps_page") return null;
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ name: "nonexistentapp" }, "uninstallApp"), ctx);
    expect(ctx.askCount).toBe(1);
    expect(invokeMock.mock.calls.some((c) => c[0] === "maint_open_apps_page")).toBe(true);
  });
});

// ── sysmon sysDisk — фильтр по букве диска (этап 39-доп) ─────────────────────
describe("sysmon sysDisk — фильтр по букве (этап 39-доп)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  // бэкенд отдаёт буквы с двоеточием («C:») — фиксируем реальную форму
  const disks = [
    { drive: "C:", total_gb: 465.5, free_gb: 196.9 },
    { drive: "D:", total_gb: 447.0, free_gb: 67.9 },
  ];

  it("с буквой — только названный диск, озвучка про него", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "sys_disk" ? disks : null));
    const ctx = makeCtx();
    await sysmon.exec?.({ kind: "sysDisk", params: { drive: "d" }, reply: "" } as Intent, ctx);
    expect(ctx.replies[0]).toContain("D:");
    expect(ctx.replies[0]).not.toContain("C:");
    expect(ctx.spoken[0]).toContain("68"); // 67.9.toFixed(0)
  });

  it("без буквы — все диски (прежнее поведение)", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "sys_disk" ? disks : null));
    const ctx = makeCtx();
    await sysmon.exec?.({ kind: "sysDisk", params: { drive: "" }, reply: "" } as Intent, ctx);
    expect(ctx.replies[0]).toContain("C:");
    expect(ctx.replies[0]).toContain("D:");
  });

  it("несуществующий диск — честная ошибка со списком имеющихся", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "sys_disk" ? disks : null));
    const ctx = makeCtx();
    await sysmon.exec?.({ kind: "sysDisk", params: { drive: "Z" }, reply: "" } as Intent, ctx);
    expect(ctx.replies[0]).toContain("Z");
    expect(ctx.replies[0]).toContain("C, D");
    expect(ctx.logs.some((l) => l.includes("нет"))).toBe(true);
  });
});

// ── maint: вердикты диска — «диск в норме» / «есть ошибки» (решение 15.11.2026) ──
describe("maint verdicts — осмысленный итог проверки диска", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setPollDelayForTest(1);
  });

  const intent = (params: Record<string, unknown>) => ({ kind: "runShell", params, reply: "" } as Intent);

  it("чистый диск: «проверка произведена — диск в норме», без хвоста вывода", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_run") return { token: "v1", mode: "async" };
      if (cmd === "maint_status") return {
        running: false, done: true, ok: true, exit: 0, marker: "", elapsed_sec: 60, op: "disk_scan",
        output: "The type of the file system is NTFS.\nWindows has scanned the file system and found no problems.\nNo further action is required.\n0 KB in bad sectors.",
      };
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx();
    await maint.exec?.(intent({ op: "disk_scan", drive: "D" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(2));
    expect(ctx.replies[1]).toContain("диск D в норме");
    expect(ctx.spoken[1]).toContain("диск в норме");
    expect(ctx.replies[1]).not.toContain("NTFS"); // чистый вердикт — без дампа
  });

  it("ошибки найдены (exit 3): предлагает исправление, детали в чате", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "maint_run") return { token: "v2", mode: "async" };
      if (cmd === "maint_status") return {
        running: false, done: true, ok: true, exit: 3, marker: "", elapsed_sec: 90, op: "disk_scan",
        output: "Errors found in file system.\nRun CHKDSK with the /F (fix) option.\n120 KB in bad sectors.",
      };
      throw new Error("unexpected " + cmd);
    });
    // отказ в панели подтверждения: предложение устранить не запускает фикс
    const ctx = makeCtx({ confirm: false });
    await maint.exec?.(intent({ op: "disk_scan", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(2));
    expect(ctx.replies[1]).toContain("есть ошибки");
    expect(ctx.replies[1]).toContain("Повреждённых секторов: 120");
    expect(ctx.replies[1]).toContain("Run CHKDSK"); // хвост с деталями
    expect(ctx.spoken[1]).toContain("обнаружены ошибки");
    await vi.waitFor(() => expect(ctx.askCount).toBe(1)); // вопрос «устранить?» задан
    const ops = invokeMock.mock.calls.filter((c) => c[0] === "maint_run").map((c) => (c[1] as { op?: string }).op);
    expect(ops).toEqual(["disk_scan"]); // «нет» — исправление не запускалось
  });

  it("disk_fix: скан → ошибки → «да» → исправлено — «диск в норме»", async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string; token?: string }) => {
      if (cmd === "maint_run") return { token: args?.op === "disk_fix" ? "fx" : "sc", mode: "async" };
      if (cmd === "maint_status") {
        if (args?.token === "fx") return {
          running: false, done: true, ok: true, exit: 1, marker: "", elapsed_sec: 120, op: "disk_fix",
          output: "Windows has made corrections to the file system.\n0 KB in bad sectors.",
        };
        return {
          running: false, done: true, ok: true, exit: 3, marker: "", elapsed_sec: 60, op: "disk_scan",
          output: "Errors found in file system.\nRun CHKDSK with the /F (fix) option.",
        };
      }
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ op: "disk_fix", drive: "D" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(4));
    expect(ctx.replies[1]).toContain("есть ошибки");
    expect(ctx.replies[3]).toContain("исправлены — диск в норме");
    expect(ctx.spoken[3]).toContain("Ошибки исправлены");
  });

  it("disk_fix: занятый том → «да» → «поставлена на перезагрузку» + подсказка", async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string; token?: string }) => {
      if (cmd === "maint_run") return { token: args?.op === "disk_fix" ? "fx" : "sc", mode: "async" };
      if (cmd === "maint_status") {
        if (args?.token === "fx") return {
          running: false, done: true, ok: true, exit: 2, marker: "", elapsed_sec: 10, op: "disk_fix",
          output: "CHKDSK cannot continue in read-only mode.\nThis volume will be checked the next time the system restarts.",
        };
        return {
          running: false, done: true, ok: true, exit: 3, marker: "", elapsed_sec: 40, op: "disk_scan",
          output: "Errors found in file system.\nRun CHKDSK with the /F (fix) option.",
        };
      }
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ op: "disk_fix", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ctx.replies.length).toBe(4));
    expect(ctx.replies[3]).toContain("перезагрузку");
    expect(ctx.replies[3]).toContain("перезагрузи компьютер");
  });

  it("скан нашёл ошибки — сам предлагает устранение; «да» запускает disk_fix", async () => {
    const ops: string[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { op?: string; token?: string }) => {
      if (cmd === "maint_run") { ops.push(args?.op ?? "?"); return { token: args?.op === "disk_fix" ? "fx" : "sc", mode: "async" }; }
      if (cmd === "maint_status") {
        if (args?.token === "fx") return {
          running: false, done: true, ok: true, exit: 1, marker: "", elapsed_sec: 90, op: "disk_fix",
          output: "Windows has made corrections to the file system.",
        };
        return {
          running: false, done: true, ok: true, exit: 3, marker: "", elapsed_sec: 40, op: "disk_scan",
          output: "Errors found in file system.",
        };
      }
      throw new Error("unexpected " + cmd);
    });
    const ctx = makeCtx({ confirm: true });
    await maint.exec?.(intent({ op: "disk_scan", drive: "C" }), ctx);
    await vi.waitFor(() => expect(ops).toEqual(["disk_scan", "disk_fix"]));
    expect(ctx.askCount).toBe(1); // вопрос «устранить?» после отчёта
    await vi.waitFor(() => expect(ctx.replies.length).toBe(4));
    expect(ctx.replies[2]).toContain("Запустил исправление");
    expect(ctx.replies[3]).toContain("исправлены — диск в норме");
  });
});
