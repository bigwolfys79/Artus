/**
 * Тесты radio (этап 40): нечёткий поиск станции (падежи, стоп-слова, рейтинг),
 * выбор потока (pickStreamUrl) и exec-ветки с двойниками радио-плеера.
 * Сами матчеры фраз — в skills.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tts.ts при загрузке musiclib (через radio.ts) спрашивает метку окна — главное окно
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invokeMock(...a),
}));

// плеер — двойник, кроме чистой pickStreamUrl (её тестируем настоящей)
vi.mock("../radioPlayer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../radioPlayer")>();
  return {
    ...actual,
    play: vi.fn(async () => {}),
    stop: vi.fn(),
    isPlaying: vi.fn(() => false),
    getNow: vi.fn(() => null),
    getLastStation: vi.fn(() => null),
    getVolume: vi.fn(() => 0.8),
    setVolume: vi.fn((v: number) => Math.min(1, Math.max(0, v))),
  };
});

import type { SkillContext } from "./types";
import type { Settings } from "../settings";
import type { Intent } from "../brain";
import { skill as radio, matchStations, type CatalogStation } from "./radio";
import { pickStreamUrl } from "../radioPlayer";
import { play, stop, isPlaying, getNow, getLastStation, getVolume, setVolume } from "../radioPlayer";

const LIST: CatalogStation[] = [
  { id: "1", name: "Европа Плюс", streams: ["https://hls-02.europeplus.ru/11/playlist.m3u8"] },
  { id: "2", name: "Русское Радио", streams: ["https://rusradio.hostingradio.ru/rusradio128.mp3", "https://rusradio.hostingradio.ru/rusradio64.mp3"] },
  { id: "3", name: "Радио Шансон", streams: ["https://chanson.hostingradio.ru/chanson256.mp3"] },
  { id: "4", name: "Радио 7", streams: ["https://hls-01.radio7.ru/13_msk/playlist.m3u8"] },
  { id: "5", name: "Рок ФМ", streams: ["https://rockfm.ru/rock.mp3"] },
  { id: "6", name: "Русский Рок", streams: ["https://rock.amgradio.ru/rusrock.aacp"] },
];

function setCatalog(list: CatalogStation[]): void {
  localStorage.setItem("artus.radio.catalog", JSON.stringify({ at: Date.now(), stations: list }));
}

function makeCtx(): SkillContext & { replies: string[]; spoken: string[]; msgs: string[]; logs: string[]; options: string[][] } {
  const s = { replies: [] as string[], spoken: [] as string[], msgs: [] as string[], logs: [] as string[], options: [] as string[][] };
  return {
    replies: s.replies,
    spoken: s.spoken,
    msgs: s.msgs,
    logs: s.logs,
    options: s.options,
    reply(text: string, _cls?: string, spoken?: string) {
      s.replies.push(text);
      if (spoken) s.spoken.push(spoken);
    },
    addMsg(_role: "user" | "artus", text: string) {
      s.msgs.push(text);
      return document.createElement("div");
    },
    typing() {},
    async askConfirm() {
      return true;
    },
    async runIntent(_intent: Intent) {},
    logChat(_kind: "user" | "artus", text: string) {
      s.logs.push(text);
    },
    offerOptions(labels: string[], _intents: Intent[]) {
      s.options.push(labels);
    },
    settings: {} as Settings,
  };
}

const run = (kind: string, params: Record<string, unknown>, ctx: SkillContext) =>
  radio.exec?.({ kind: kind as Intent["kind"], params, reply: "" } as Intent, ctx);

describe("radio — нечёткий поиск станции", () => {
  it("точное совпадение после удаления стоп-слов", () => {
    expect(matchStations(LIST, "русское радио")[0]?.st.name).toBe("Русское Радио");
  });
  it("приёмка 16.11: «русское радио» — прямое включение, а не список («Русское FM» не перебивает)", () => {
    const list: CatalogStation[] = [
      ...LIST,
      { id: "12", name: "Русское FM", streams: ["https://rufm.amgradio.ru/rufm.aacp"] },
      { id: "13", name: "Русское Радио Беларусь", streams: ["https://ru.by/1.mp3"] },
    ];
    const hits = matchStations(list, "русское радио");
    expect(hits[0]?.st.name).toBe("Русское Радио");
    expect(hits[0].score - (hits[1]?.score ?? 0)).toBeGreaterThanOrEqual(30); // уверенно
  });
  it("падежи: «европу плюс» → Европа Плюс (общая приставка)", () => {
    expect(matchStations(LIST, "европу плюс")[0]?.st.name).toBe("Европа Плюс");
  });
  it("одно слово из названия: «шансон» → Радио Шансон", () => {
    expect(matchStations(LIST, "шансон")[0]?.st.name).toBe("Радио Шансон");
  });
  it("транслит: STT пишет «юмор фм» кириллицей — находим «Юмор FM» (латиница в каталоге)", () => {
    const catalog: CatalogStation[] = [
      ...LIST,
      { id: "7", name: "Юмор FM", streams: ["https://humorfm.ru/humorfm495/playlist.m3u8"] },
    ];
    expect(matchStations(catalog, "юмор фм")[0]?.st.name).toBe("Юмор FM");
  });
  it("STT-шум: «юбар фм» (искажённое «юмор») → семья «Юмор FM» с сильным токеном", () => {
    const catalog: CatalogStation[] = [
      ...LIST,
      { id: "7", name: "Юмор FM", streams: ["https://humorfm.ru/humorfm495/playlist.m3u8"] },
      { id: "8", name: "Юмор FM Беларусь", streams: ["https://player.humorfm.by/HUM-HIGHapp/playlist.m3u8"] },
    ];
    const hits = matchStations(catalog, "юбар фм");
    expect(hits[0]?.st.name).toBe("Юмор FM");
    expect(hits[0].strong).toBeGreaterThanOrEqual(1); // «юбар»≈«юмор», расстояние 2
  });
  it("бессвязный запрос («здрасьте фм») — только слабый матч по короткому «фм», strong=0", () => {
    const hits = matchStations(LIST, "здрасьте фм");
    for (const h of hits) expect(h.strong).toBe(0);
  });
  it("цифры в названии: «радио 7» → Радио 7", () => {
    expect(matchStations(LIST, "радио 7")[0]?.st.name).toBe("Радио 7");
  });
  it("точное выше вхождения; «рок» двусмысленен — оба кандидата рядом", () => {
    const ranked = matchStations(LIST, "рок");
    expect(ranked.length).toBeGreaterThanOrEqual(2);
    expect(ranked[1].score - ranked[0].score).toBeLessThan(50); // выбор через offerOptions
  });
  it("незнакомое слово — пусто", () => {
    expect(matchStations(LIST, "абракадабра")).toEqual([]);
  });
  it("голое «радио» без названия — пусто (это bare-команда, не поиск)", () => {
    expect(matchStations(LIST, "радио")).toEqual([]);
    expect(matchStations(LIST, "радиостанцию")).toEqual([]);
  });
});

describe("radio — выбор потока", () => {
  it("прямая https-ссылка предпочтительнее http и m3u8", () => {
    expect(pickStreamUrl(["http://a.mp3", "https://b.aac", "https://c.m3u8"])).toBe("https://b.aac");
  });
  it("без https — прямая http; только HLS — плейлист", () => {
    expect(pickStreamUrl(["http://a.mp3", "https://c.m3u8"])).toBe("http://a.mp3");
    expect(pickStreamUrl(["https://hls.example/playlist.m3u8"])).toBe("https://hls.example/playlist.m3u8");
  });
  it("пустой список — null", () => {
    expect(pickStreamUrl([])).toBeNull();
  });
});

describe("radio — exec: включение и остановка", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    localStorage.clear();
    setCatalog(LIST);
    vi.mocked(play).mockClear();
    vi.mocked(stop).mockClear();
    vi.mocked(isPlaying).mockImplementation(() => false);
    vi.mocked(getNow).mockImplementation(() => null);
    vi.mocked(getLastStation).mockImplementation(() => null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("radioPlay: найденная станция — играем прямую ссылку", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "русское радио" }, ctx);
    expect(play).toHaveBeenCalledWith({ id: "2", name: "Русское Радио", url: "https://rusradio.hostingradio.ru/rusradio128.mp3" });
    expect(ctx.replies[0]).toContain("Русское Радио");
    expect(ctx.logs.some((l) => l.includes("Играет радио"))).toBe(true);
  });

  it("radioPlay: падеж запроса тоже играет", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "европу плюс" }, ctx);
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ name: "Европа Плюс" }));
  });

  it("radioPlay: только HLS — плееру уходит плейлист", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "радио 7" }, ctx);
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ url: "https://hls-01.radio7.ru/13_msk/playlist.m3u8" }));
  });

  it("radioPlay: двусмысленность — offerOptions с номерами", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "рок" }, ctx);
    expect(play).not.toHaveBeenCalled();
    expect(ctx.options[0]?.length).toBeGreaterThanOrEqual(2);
  });

  it("radioPlay: неизвестная станция — подсказка, плеер молчит", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "абракадабра" }, ctx);
    expect(play).not.toHaveBeenCalled();
    expect(ctx.replies[0]).toContain("абракадабра");
    expect(ctx.replies[0]).toContain("добавь радио");
  });

  it("radioPlay: точное имя закладки musiclib сильнее каталога", async () => {
    localStorage.setItem("artus.radio", JSON.stringify([{ name: "Русское", url: "https://my.example/stream.mp3" }]));
    const ctx = makeCtx();
    await run("radioPlay", { query: "русское" }, ctx);
    expect(play).toHaveBeenCalledWith({ id: "", name: "Русское", url: "https://my.example/stream.mp3" });
  });

  it("radioPlay без имени: последняя станция, если была", async () => {
    vi.mocked(getLastStation).mockImplementation(() => ({ id: "2", name: "Русское Радио", url: "https://rusradio.hostingradio.ru/rusradio128.mp3" }));
    const ctx = makeCtx();
    await run("radioPlay", { query: "" }, ctx);
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ name: "Русское Радио" }));
    expect(ctx.replies[0]).toContain("Последняя станция");
  });

  it("radioPlay без имени и без истории: подсказка с популярным", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "" }, ctx);
    expect(play).not.toHaveBeenCalled();
    expect(ctx.replies[0]).toContain("Назовите станцию");
  });

  it("radioPlay: станция не отвечает — ошибка и журнал radio:play", async () => {
    vi.mocked(play).mockImplementation(async () => {
      throw new Error("timeout");
    });
    const ctx = makeCtx();
    await run("radioPlay", { query: "русское радио" }, ctx);
    expect(ctx.replies.some((r) => r.includes("не отвечает"))).toBe(true);
    expect(ctx.logs.some((l) => l.includes("поток не ответил"))).toBe(true);
  });

  it("первый поток лёг — пробуем второй URL станции", async () => {
    const list: CatalogStation[] = [
      { id: "9", name: "Двойная", streams: ["https://down.example/one.mp3", "https://ok.example/two.m3u8"] },
    ];
    setCatalog(list);
    vi.mocked(play).mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes("down.")) throw new Error("timeout");
    });
    const ctx = makeCtx();
    await run("radioPlay", { query: "двойная" }, ctx);
    expect(play).toHaveBeenCalledTimes(2);
    expect(play).toHaveBeenLastCalledWith(expect.objectContaining({ url: "https://ok.example/two.m3u8" }));
    expect(ctx.replies[0]).toContain("Двойная");
  });

  it("все потоки легли — предлагаются похожие по названию, а не произвольные FM", async () => {
    const list: CatalogStation[] = [
      { id: "10", name: "Юмор FM", streams: ["https://down.example/humor.m3u8"] },
      { id: "11", name: "Юмор FM Беларусь", streams: ["https://ok.example/by.m3u8"] },
      { id: "12", name: "Relax FM", streams: ["https://ok.example/relax.mp3"] },
    ];
    setCatalog(list);
    vi.mocked(play).mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes("down.")) throw new Error("timeout");
    });
    const ctx = makeCtx();
    await run("radioPlay", { query: "юмор фм" }, ctx);
    expect(ctx.replies.some((r) => r.includes("не отвечает"))).toBe(true);
    expect(ctx.options[0]).toContain("Юмор FM Беларусь");
    expect(ctx.options[0]).not.toContain("Relax FM"); // короткий «фм» не делает станцию похожей
  });

  it("бессвязный запрос — без бесконечного списка похожих, честное «не нашла»", async () => {
    const ctx = makeCtx();
    await run("radioPlay", { query: "здрасьте фм" }, ctx);
    expect(play).not.toHaveBeenCalled();
    expect(ctx.options).toHaveLength(0);
    expect(ctx.replies[0]).toContain("в каталоге нет");
  });

  it("radioStop: играет — стоп; не играет — честный ответ", async () => {
    vi.mocked(isPlaying).mockImplementation(() => true);
    vi.mocked(getNow).mockImplementation(() => ({ id: "2", name: "Русское Радио", url: "" }));
    let ctx = makeCtx();
    await run("radioStop", {}, ctx);
    expect(stop).toHaveBeenCalled();
    expect(ctx.replies[0]).toContain("выключила");

    vi.mocked(isPlaying).mockImplementation(() => false);
    ctx = makeCtx();
    await run("radioStop", {}, ctx);
    expect(ctx.replies[0]).toContain("не играет");
  });

  it("radioNext: без текущей — первая из каталога", async () => {
    const ctx = makeCtx();
    await run("radioNext", {}, ctx);
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ name: "Европа Плюс" }));
  });

  it("radioVolume: проценты → 0..1", async () => {
    const ctx = makeCtx();
    await run("radioVolume", { value: 40 }, ctx);
    expect(setVolume).toHaveBeenCalledWith(0.4);
    expect(ctx.replies[0]).toContain("40%");
  });

  it("radioVolume: громче — шаг вверх", async () => {
    vi.mocked(getVolume).mockImplementation(() => 0.5);
    const ctx = makeCtx();
    await run("radioVolume", { delta: "up" }, ctx);
    expect(setVolume).toHaveBeenCalledWith(0.65);
  });

  it("radioRefresh: каталог от Rust кладётся в localStorage", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "radio_fetch_catalog") return LIST;
      return null;
    });
    const ctx = makeCtx();
    await run("radioRefresh", {}, ctx);
    expect(ctx.replies[0]).toContain("Обновила каталог");
    const saved = JSON.parse(localStorage.getItem("artus.radio.catalog") ?? "{}") as { stations: CatalogStation[] };
    expect(saved.stations).toHaveLength(LIST.length);
  });

  it("radioRefresh: сеть упала — ошибка в чат и журнал", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "radio_fetch_catalog") throw new Error("offline");
      return null;
    });
    const ctx = makeCtx();
    await run("radioRefresh", {}, ctx);
    expect(ctx.replies[0]).toContain("Не смогла обновить");
    expect(ctx.logs.some((l) => l.includes("не обновился"))).toBe(true);
  });
});
