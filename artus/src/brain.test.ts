/**
 * Тесты мозга (brain.parse): фраза → намерение. Характеризационные — фиксируют
 * ТЕКУЩЕЕ поведение как эталон: если тест падает после правки, значит сломался
 * чей-то командный маршрут. Новые маршруты brain добавляются сюда (ru и en).
 */
import { describe, expect, it } from "vitest";
import { fixLayout, parse, parseSiteClose } from "./brain";

describe("parse — приложения и сайты", () => {
  const cases: [string, string][] = [
    ["открой хром", "openApp"],
    ["запусти калькулятор", "openApp"],
    ["открой youtube.com", "openUrl"],
    ["открой https://example.com", "openUrl"],
  ];
  for (const [text, kind] of cases) {
    it(`«${text}» → ${kind}`, () => {
      expect(parse(text)!.kind).toBe(kind);
    });
  }
});

describe("parse — поиск (браузер) и погода", () => {
  it("«найди котиков» → search", () => {
    expect(parse("найди котиков")!.kind).toBe("search");
  });
  it("«найди в интернете новости» НЕ должен уйти в браузерный search — его перехватывает webanswer", () => {
    // этот кейс документирует приоритет: skillMatch(webanswer) стоит раньше parse
    expect(parse("найди в интернете новости")!.kind).toBe("search");
  });
  it("«погода в москве» → weather", () => {
    expect(parse("погода в москве")!.kind).toBe("weather");
  });
  it("«погода завтра» — флаг tomorrow", () => {
    expect(parse("погода завтра")!.params.tomorrow).toBe(true);
    expect(parse("погода сегодня")!.params.tomorrow).toBe(false);
  });
  it("«открой погоду» в parse уходит в openApp — спец-случай «открой погоду» (brain.ts:436) стоит ПОСЛЕ openApp и в parse недостижим; перехватывает скилл/browser до parse", () => {
    // характеризационный: если поменяешь порядок матчеров в brain.ts — тест напомнит
    expect(parse("открой погоду")!.kind).toBe("openApp");
  });
});

describe("fixLayout — раскладка клавиатуры", () => {
  it("«открой на twitch samoylov нижнее подчеркивание» → twitchPick, служебные слова вырезаны, латиница", () => {
    const i = parse("открой на twitch samoylov нижнее подчеркивание")!;
    expect(i.kind).toBe("twitchPick");
    expect(i.params.query).toBe("samoylov"); // «нижнее подчеркивание» вырезано, транслит
  });

  it("«открой на твиче самойлов» → twitchPick с транслитерацией (samoylov)", () => {
    const i = parse("открой на твиче самойлов")!;
    expect(i.kind).toBe("twitchPick");
    expect(i.params.query).toBe("samoylov");
  });

  it("«закрой канал самойлов на твиче» → siteClose Twitch (не поиск канала!)", () => {
    const i = parse("закрой канал самойлов на твиче")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.site).toBe("Twitch");
    expect(i.params.channel).toBe("samoylov");
    expect(i.params.all).toBeUndefined();
  });

  it("«закрой стрим арвен93 на твиче» → siteClose с транслитерацией", () => {
    const i = parse("закрой стрим арвен93 на твиче")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.site).toBe("Twitch");
    expect(i.params.channel).toBe("arven93");
  });

  it("«закрой видео на ютубе» → siteClose YouTube (не поиск)", () => {
    const i = parse("закрой видео на ютубе")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.site).toBe("YouTube");
    expect(i.params.channel).toBeUndefined();
  });

  it("«закрой канал академии на ютубе» → siteClose YouTube с raw (кириллица в заголовке)", () => {
    const i = parse("закрой канал академии на ютубе")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.site).toBe("YouTube");
    expect(i.params.channel).toBe("akademii");
    expect(i.params.raw).toBe("академии");
  });
});

describe("parse — свой звук vs звук вкладки (кейс 2026-11-10)", () => {
  it("«выключи звук» → volume (свой звук)", () => {
    expect(parse("выключи звук")!.kind).toBe("volume");
    expect(parse("убери звук")!.kind).toBe("volume");
  });
  it("«выключи звук твича» — volume-матчер пропускает (перехватит browser.ts tabMute раньше parse)", () => {
    // характеризация guard'а: важно, что это НЕ volume; что вернёт parse дальше
    // (openApp) — неважно, в реальном конвейере phrase уходит в tabMute до parse
    expect(parse("выключи звук твича")!.kind).not.toBe("volume");
  });
});

describe("parse — открытие YouTube-канала (кейс 2026-11-10: уходило в корень ютуба)", () => {
  it("латиница → прямой @handle", () => {
    const i = parse("открой на youtube arvin93")!;
    expect(i.kind).toBe("openUrl");
    expect(i.params.url).toBe("https://www.youtube.com/@arvin93");
  });
  it("«канал шумора» — слово «канал» срезается, кириллица → поиск по каналам", () => {
    const i = parse("открой на youtube канал шумора")!;
    expect(i.kind).toBe("openUrl");
    expect(String(i.params.url)).toContain("search_query=");
    expect(String(i.params.url)).toContain("sp=EgIQAg%3D%3D");
  });
  it("«@handle» в начале срезается", () => {
    expect(parse("открой на youtube @lofigirl")!.params.url).toBe("https://www.youtube.com/@lofigirl");
  });
});

describe("parseSiteClose — вариации закрытия вкладок Twitch/YouTube", () => {
  it("«закрой твич» → без канала и без all", () => {
    const i = parseSiteClose("закрой твич")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.site).toBe("Twitch");
    expect(i.params.channel).toBeUndefined();
    expect(i.params.all).toBeUndefined();
  });
  it("«закрой вкладку твич» (кириллица) → siteClose Twitch", () => {
    expect(parseSiteClose("закрой вкладку твич")!.params.site).toBe("Twitch");
  });
  it("«закрой вкладку twitch» (латиница) → siteClose Twitch", () => {
    expect(parseSiteClose("закрой вкладку twitch")!.params.site).toBe("Twitch");
  });
  it("«закрой вкладку ютуба» → siteClose YouTube", () => {
    expect(parseSiteClose("закрой вкладку ютуба")!.params.site).toBe("YouTube");
  });
  it("«закрой вкладку youtube» → siteClose YouTube", () => {
    expect(parseSiteClose("закрой вкладку youtube")!.params.site).toBe("YouTube");
  });
  it("«закрой все вкладки твича» → all", () => {
    const i = parseSiteClose("закрой все вкладки твича")!;
    expect(i.kind).toBe("siteClose");
    expect(i.params.all).toBe(true);
    expect(i.params.channel).toBeUndefined();
  });
  it("«закрой обе вкладки на твиче» → all", () => {
    expect(parseSiteClose("закрой обе вкладки на твиче")!.params.all).toBe(true);
  });
  it("«закрой все вкладки ютуба» → all, YouTube", () => {
    const i = parseSiteClose("закрой все вкладки ютуба")!;
    expect(i.params.all).toBe(true);
    expect(i.params.site).toBe("YouTube");
  });
  it("«закрой вкладку с каналом самойлов на твиче» → канал samoylov", () => {
    expect(parseSiteClose("закрой вкладку с каналом самойлов на твиче")!.params.channel).toBe("samoylov");
  });
  it("«закрой на твиче самойлов» (хвост-порядок) → канал samoylov", () => {
    expect(parseSiteClose("закрой на твиче самойлов")!.params.channel).toBe("samoylov");
  });
  it("не-закрытие («открой вкладку твич») → null", () => {
    expect(parseSiteClose("открой вкладку твич")).toBeNull();
  });
  it("сайт не назван («закрой вкладку») → null", () => {
    expect(parseSiteClose("закрой вкладку")).toBeNull();
  });
  it("оба сайта сразу — неоднозначно → null", () => {
    expect(parseSiteClose("закрой вкладки твича и ютуба")).toBeNull();
  });

  it("«включи музыку на twitch» (латинский twitch) → ytPlay с дефолтным запросом", () => {
    const i = parse("включи музыку на twitch")!;
    expect(i.kind).toBe("ytPlay");
    expect(i.params.site).toBe("Twitch");
  });

  it("латиница, набранная в ru-раскладке, конвертируется («ghbdtn» → «привет»)", () => {
    expect(fixLayout("ghbdtn")).toBe("привет");
  });
  it("кириллица возвращается пустой (конвертация не нужна)", () => {
    expect(fixLayout("привет")).toBe("");
  });
});

describe("parse — напоминания «сделай напоминание …» (кейс 2026-11-10)", () => {
  it("текст до времени: «сделай напоминание выключить курицу через 10 минут»", () => {
    const i = parse("сделай напоминание выключить курицу через 10 минут")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("выключить курицу");
  });
  it("время до текста: «через 10 минут сделай напоминание выключить курицу»", () => {
    const i = parse("через 10 минут сделай напоминание выключить курицу")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("выключить курицу");
  });
  it("время в середине: «сделай напоминание через 10 минут выключить курицу»", () => {
    const i = parse("сделай напоминание через 10 минут выключить курицу")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("выключить курицу");
  });
  it("поставь напоминание + словесное число: «поставь напоминание позвонить маме через час»", () => {
    const i = parse("поставь напоминание позвонить маме через час")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("позвонить маме");
  });
  it("en: «set a reminder to turn off the stove in 10 minutes»", () => {
    const i = parse("set a reminder to turn off the stove in 10 minutes")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("turn off the stove");
  });
  it("en: «remind me to call mom in 20 minutes»", () => {
    const i = parse("remind me to call mom in 20 minutes")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("call mom");
  });
  it("старый формат жив: «напомни через 10 минут выключить плиту»", () => {
    const i = parse("напомни через 10 минут выключить плиту")!;
    expect(i.kind).toBe("reminder");
    expect(i.params.text).toBe("выключить плиту");
  });
});

describe("exit — мгновенные команды закрытия (кейс «выход» 15.11.2026)", () => {
  it("«выход» и «выходи» — exit без LLM", () => {
    expect(parse("выход")?.kind).toBe("exit");
    expect(parse("выходи")?.kind).toBe("exit");
    expect(parse("выключись")?.kind).toBe("exit");
    // не задеваем другие фразы: «выход из чата» не ядро
    expect(parse("выход из программы")?.kind).not.toBe("exit");
  });
});
