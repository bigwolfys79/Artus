/**
 * Тесты мозга (brain.parse): фраза → намерение. Характеризационные — фиксируют
 * ТЕКУЩЕЕ поведение как эталон: если тест падает после правки, значит сломался
 * чей-то командный маршрут. Новые маршруты brain добавляются сюда (ru и en).
 */
import { describe, expect, it } from "vitest";
import { fixLayout, parse } from "./brain";

describe("parse — приложения и сайты", () => {
  const cases: [string, string][] = [
    ["открой хром", "openApp"],
    ["запусти калькулятор", "openApp"],
    ["открой youtube.com", "openUrl"],
    ["открой https://example.com", "openUrl"],
  ];
  for (const [text, kind] of cases) {
    it(`«${text}» → ${kind}`, () => {
      expect(parse(text).kind).toBe(kind);
    });
  }
});

describe("parse — поиск (браузер) и погода", () => {
  it("«найди котиков» → search", () => {
    expect(parse("найди котиков").kind).toBe("search");
  });
  it("«найди в интернете новости» НЕ должен уйти в браузерный search — его перехватывает webanswer", () => {
    // этот кейс документирует приоритет: skillMatch(webanswer) стоит раньше parse
    expect(parse("найди в интернете новости").kind).toBe("search");
  });
  it("«погода в москве» → weather", () => {
    expect(parse("погода в москве").kind).toBe("weather");
  });
  it("«погода завтра» — флаг tomorrow", () => {
    expect(parse("погода завтра").params.tomorrow).toBe(true);
    expect(parse("погода сегодня").params.tomorrow).toBe(false);
  });
  it("«открой погоду» в parse уходит в openApp — спец-случай «открой погоду» (brain.ts:436) стоит ПОСЛЕ openApp и в parse недостижим; перехватывает скилл/browser до parse", () => {
    // характеризационный: если поменяешь порядок матчеров в brain.ts — тест напомнит
    expect(parse("открой погоду").kind).toBe("openApp");
  });
});

describe("fixLayout — раскладка клавиатуры", () => {
  it("«открой на twitch samoylov нижнее подчеркивание» → ytPlay, служебные слова вырезаны, латиница", () => {
    const i = parse("открой на twitch samoylov нижнее подчеркивание");
    expect(i.kind).toBe("ytPlay");
    expect(i.params.site).toBe("Twitch");
    expect(i.params.query).toBe("samoylov"); // «нижнее подчеркивание» вырезано, транслит
  });

  it("«открой на твиче самойлов» → ytPlay с транслитерацией (samoylov)", () => {
    const i = parse("открой на твиче самойлов");
    expect(i.kind).toBe("ytPlay");
    expect(i.params.query).toBe("samoylov");
  });

  it("«включи музыку на twitch» (латинский twitch) → ytPlay с дефолтным запросом", () => {
    const i = parse("включи музыку на twitch");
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
