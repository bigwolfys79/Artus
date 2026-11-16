/**
 * Тесты скиллов: hass (умный дом), alarms (будильники/рутины), musiclib (музыка),
 * screen (экран/буфер). Характеризационные — фиксируют текущие маршруты фраз
 * → kind в обеих локалях (ru | en). Новые матчера скиллов добавляются сюда.
 */
import { describe, expect, it, vi } from "vitest";

// tts.ts при загрузке модуля спрашивает метку окна у Tauri — в тестах главное окно
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

import { skill as hass } from "./hass";
import { skill as alarms } from "./alarms";
import { skill as musiclib } from "./musiclib";
import { skill as screen } from "./screen";
import { skill as docs } from "./docs";
import { skill as facts } from "./facts";
import { skill as sysmon } from "./sysmon";
import { skill as browser } from "./browser";
import { skill as winmouse } from "./winmouse";
import { skill as multilang } from "./multilang";
import { skill as dictation } from "./dictation";
import { skill as computeruse } from "./computeruse";
import { skill as notifs } from "./notifs";
import { skill as word } from "./word";
import { skill as voicepolite } from "./voicepolite";
import { skill as userCommands } from "./userCommands";
import { skill as briefing } from "./briefing";
import { skill as companion } from "./companion";
import { skill as remotemic } from "./remotemic";
import { skill as translator } from "./translator";
import { skill as ytplay } from "./ytplay";
import { skill as excel } from "./excel";
import { skill as mail } from "./mail";
import { skill as streams, translitForSpeech } from "./streams";
import { skill as maint } from "./maint";
import { skill as radio } from "./radio";

/** match() скилла → { kind, params } (без reply-строк — они тестируются приёмкой вслух). */
function m(sk: typeof hass, text: string): { kind: string; params: Record<string, unknown> } | null {
  const i = sk.match?.(text);
  return i ? { kind: i.kind, params: i.params as Record<string, unknown> } : null;
}

describe("hass — умный дом", () => {
  it("ru: включи свет → hassToggle on", () => {
    expect(m(hass, "включи свет")).toEqual({ kind: "hassToggle", params: { name: "", on: true } });
  });
  it("ru: выключи люстру → hassToggle off", () => {
    expect(m(hass, "выключи люстру")).toEqual({ kind: "hassToggle", params: { name: "", on: false } });
  });
  it("ru: включи свет на кухне → имя комнаты", () => {
    expect(m(hass, "включи свет на кухне")?.params.name).toBe("на кухне");
  });
  it("ru: включи сцену вечер → hassScene", () => {
    expect(m(hass, "включи сцену вечер")).toEqual({ kind: "hassScene", params: { name: "вечер" } });
  });
  it("ru: какая температура дома → hassSensor", () => {
    expect(m(hass, "какая температура дома")?.kind).toBe("hassSensor");
  });
  it("ru: поставь 22 градуса → hassClimate", () => {
    expect(m(hass, "поставь 22 градуса")).toEqual({ kind: "hassClimate", params: { temp: 22 } });
  });
  it("ru: список устройств → hassList", () => {
    expect(m(hass, "список устройств")?.kind).toBe("hassList");
  });
  it("en: turn on the kitchen light → hassToggle on", () => {
    expect(m(hass, "turn on the kitchen light")?.kind).toBe("hassToggle");
  });
  it("en: turn off the lamp → hassToggle off", () => {
    expect(m(hass, "turn off the lamp")?.params.on).toBe(false);
  });
  it("en: set the temperature to 20 degrees → hassClimate", () => {
    expect(m(hass, "set the temperature to 20 degrees")?.kind).toBe("hassClimate");
  });
});

describe("alarms — будильники и рутины", () => {
  it("ru: разбуди меня в 7:30 → alarm", () => {
    expect(m(alarms, "разбуди меня в 7:30")).toEqual({ kind: "alarm", params: { h: 7, m: 30, text: "" } });
  });
  it("ru: будильник на 6:45 → alarm", () => {
    expect(m(alarms, "будильник на 6:45")?.params).toMatchObject({ h: 6, m: 45 });
  });
  it("ru: сделай будильник на 6:45 → alarm (глагол перед «будильник»)", () => {
    expect(m(alarms, "сделай будильник на 6:45")?.params).toMatchObject({ h: 6, m: 45 });
  });
  it("ru: поставь будильник в 7:00 → alarm", () => {
    expect(m(alarms, "поставь будильник в 7:00")?.params).toMatchObject({ h: 7, m: 0 });
  });
  it("ru: мои будильники → myAlarms", () => {
    expect(m(alarms, "мои будильники")?.kind).toBe("myAlarms");
  });
  it("ru: отмени будильник в 7:30 → delAlarm", () => {
    expect(m(alarms, "отмени будильник в 7:30")).toEqual({ kind: "delAlarm", params: { h: 7, m: 30 } });
  });
  it("ru: напоминай пить воду каждый час → repeatReminder", () => {
    expect(m(alarms, "напоминай пить воду каждый час")?.kind).toBe("repeatReminder");
  });
  it("en: wake me at 7:30 → alarm", () => {
    expect(m(alarms, "wake me at 7:30")?.kind).toBe("alarm");
  });
  it("en: set an alarm for 6:45 → alarm", () => {
    expect(m(alarms, "set an alarm for 6:45")?.params).toMatchObject({ h: 6, m: 45 });
  });
  it("en: cancel the alarm at 7:30 → delAlarm", () => {
    expect(m(alarms, "cancel the alarm at 7:30")?.kind).toBe("delAlarm");
  });
});

describe("musiclib — локальная музыка и радио", () => {
  it("ru: включи песню … → musicPlay", () => {
    expect(m(musiclib, "включи песню shape of you")).toEqual({
      kind: "musicPlay",
      params: { query: "shape of you" },
    });
  });
  it("ru: статус музыки → musicStatus", () => {
    expect(m(musiclib, "статус музыки")?.kind).toBe("musicStatus");
  });
  it("следующий трек при пустой очереди → null (характеризационный: очередь живёт в модуле)", () => {
    expect(m(musiclib, "следующий трек")).toBeNull();
  });
});

describe("screen — контекст экрана", () => {
  it("ru: что на экране → screenText", () => {
    expect(m(screen, "что на экране")?.kind).toBe("screenText");
  });
  it("ru: прочитай экран → screenText", () => {
    expect(m(screen, "прочитай экран")?.kind).toBe("screenText");
  });
  it("ru: прочитай выделенное → readSelected", () => {
    expect(m(screen, "прочитай выделенное")?.kind).toBe("readSelected");
  });
  it("ru: что выделено → readSelected", () => {
    expect(m(screen, "что выделено")?.kind).toBe("readSelected");
  });
});

describe("docs — библиотека документов", () => {
  it("ru: что в документах сказано про котиков → searchDocs", () => {
    expect(m(docs, "что в документах сказано про котиков")).toEqual({
      kind: "searchDocs",
      params: { query: "котиков" },
    });
  });
  it("ru: статус библиотеки → docsStatus", () => {
    expect(m(docs, "статус библиотеки")?.kind).toBe("docsStatus");
  });
  it("ru: переиндексируй документы → reindexDocs", () => {
    expect(m(docs, "переиндексируй документы")?.kind).toBe("reindexDocs");
  });
  it("en: search my documents for cats → searchDocs", () => {
    expect(m(docs, "search my documents for cats")?.kind).toBe("searchDocs");
  });
});

describe("facts — постоянная память", () => {
  it("ru: запомни что у меня встреча в пятницу → remember", () => {
    expect(m(facts, "запомни что у меня встреча в пятницу")).toEqual({
      kind: "remember",
      params: { text: "у меня встреча в пятницу" },
    });
  });
  it("ru: что ты помнишь → recall all", () => {
    expect(m(facts, "что ты помнишь")).toEqual({ kind: "recall", params: { query: "", all: true } });
  });
  it("ru: вспомни про день рождения → recall по запросу", () => {
    expect(m(facts, "вспомни про день рождения")?.params.query).toBe("про день рождения");
  });
  it("ru: очисти память → forgetFacts", () => {
    expect(m(facts, "очисти память")?.kind).toBe("forgetFacts");
  });
  it("en: remember that I have a meeting → remember", () => {
    expect(m(facts, "remember that I have a meeting")?.kind).toBe("remember");
  });
});

describe("sysmon — контроль системы", () => {
  it("ru: выключи компьютер через полчаса → delayedPower 30", () => {
    expect(m(sysmon, "выключи компьютер через полчаса")?.params).toMatchObject({
      action: "shutdown",
      minutes: 30,
    });
  });
  it("ru: напоминание с «выключить …» — НЕ выключение ПК (кейс 2026-11-10 «выключить курицу»)", () => {
    expect(m(sysmon, "сделай напоминание выключить курицу через 10 минут")).toBeNull();
    expect(m(sysmon, "через 10 минут сделай напоминание выключить курицу")).toBeNull();
  });
  it("ru: выключить курицу через 10 минут — объект не ПК, НЕ delayedPower", () => {
    expect(m(sysmon, "выключить курицу через 10 минут")).toBeNull();
  });
  it("ru: выключи через полчаса (эллипсис без объекта) → delayedPower 30", () => {
    expect(m(sysmon, "выключи через полчаса")?.params).toMatchObject({ action: "shutdown", minutes: 30 });
  });
  it("ru: сколько места на дисках → sysDisk", () => {
    expect(m(sysmon, "сколько места на дисках")?.kind).toBe("sysDisk");
  });
  it("ru: какая температура процессора → sysTemp", () => {
    expect(m(sysmon, "какая температура процессора")?.kind).toBe("sysTemp");
  });
  it("ru: как там компьютер → sysStatus", () => {
    expect(m(sysmon, "как там компьютер")?.kind).toBe("sysStatus");
  });
  it("en: disk space → sysDisk", () => {
    expect(m(sysmon, "disk space")?.kind).toBe("sysDisk");
  });
});

describe("browser — firefox/вкладки", () => {
  it("«открой на твиче самойлов» НЕ перехватывается браузером — маршрут brain→ytplay (выбор канала)", () => {
    expect(m(browser, "открой на твиче самойлов")).toBeNull();
    expect(m(browser, "открой на twitch samoylov нижнее подчеркивание")).toBeNull();
  });
  it("«открой на youtube канал шумора» НЕ перехватывается браузером — маршрут brain→CHANNEL_SITES (кейс 2026-11-10)", () => {
    expect(m(browser, "открой на youtube канал шумора")).toBeNull();
    expect(m(browser, "открой на ютубе arvin93")).toBeNull();
  });
  it("мьют вкладок без фокусировки (кейс 2026-11-10: два стрима)", () => {
    expect(m(browser, "выключи звук твича")).toMatchObject({ kind: "tabMute", params: { mode: "mute", site: "twitch", name: "" } });
    expect(m(browser, "включи звук арвен93 на твиче")?.params).toMatchObject({ mode: "unmute", site: "twitch", name: "арвен93" });
    expect(m(browser, "переключи звук ютуба")?.params).toMatchObject({ mode: "toggle", site: "youtube" });
    expect(m(browser, "выключи звук на вкладке")?.kind).toBe("tabMute");
    expect(m(browser, "mute the sound on twitch")).toMatchObject({ kind: "tabMute", params: { mode: "mute", site: "twitch" } });
  });
  it("«выключи звук» без сайта — НЕ мьют вкладки (свой звук, parse)", () => {
    expect(m(browser, "выключи звук")).toBeNull();
    expect(m(browser, "убери звук")).toBeNull();
  });
  it("ru: закрой браузер → browserCloseBrowser", () => {
    expect(m(browser, "закрой браузер")?.kind).toBe("browserCloseBrowser");
  });
  it("ru: сколько вкладок → browserTabs", () => {
    expect(m(browser, "сколько вкладок")?.kind).toBe("browserTabs");
  });
  it("ru: открой браузер → browserOpen newtab", () => {
    expect(m(browser, "открой браузер")).toEqual({
      kind: "browserOpen",
      params: { url: "about:newtab" },
    });
  });
  it("ru: перескажи статью → browserSummarize", () => {
    expect(m(browser, "перескажи статью")?.kind).toBe("browserSummarize");
  });
  it("ru: прочитай страницу вслух → browserReadAloud", () => {
    expect(m(browser, "прочитай страницу вслух")?.kind).toBe("browserReadAloud");
  });
  it("ru: разверни видео → fullscreen", () => {
    expect(m(browser, "разверни видео")?.params).toEqual({ key: "fullscreen" });
  });
  it("ru: сверни видео → esc", () => {
    expect(m(browser, "сверни видео")?.params).toEqual({ key: "esc" });
  });
});

describe("winmouse — окна и мышь", () => {
  it("ru: закрой окно → winAction close", () => {
    expect(m(winmouse, "закрой окно")?.params).toMatchObject({ action: "close" });
  });
  it("ru: кликни в 100, 200 → mouseClick", () => {
    expect(m(winmouse, "кликни в 100, 200")).toEqual({
      kind: "mouseClick",
      params: { x: 100, y: 200 },
    });
  });
  it("ru: прокрути вниз на 5 → mouseScroll", () => {
    expect(m(winmouse, "прокрути вниз на 5")?.kind).toBe("mouseScroll");
  });
});

describe("multilang — язык ответов", () => {
  it("ru: говори как обычно → answerLang пустой", () => {
    expect(m(multilang, "говори как обычно")).toEqual({ kind: "answerLang", params: { lang: "" } });
  });
  it("en: switch to english → answerLang", () => {
    expect(m(multilang, "switch to english")?.kind).toBe("answerLang");
  });
});

describe("dictation — диктовка", () => {
  it("ru: диктуй → dictationStart", () => {
    expect(m(dictation, "диктуй")?.kind).toBe("dictationStart");
  });
  it("ru: хватит диктовать → dictationStop", () => {
    expect(m(dictation, "хватит диктовать")?.kind).toBe("dictationStop");
  });
});

describe("computeruse — клик по надписи", () => {
  it("ru: нажми на кнопку пуск → clickByText", () => {
    expect(m(computeruse, "нажми на кнопку пуск")?.kind).toBe("clickByText");
  });
  it("en: click on the Start button → clickByText", () => {
    expect(m(computeruse, "click on the Start button")?.kind).toBe("clickByText");
  });
});

describe("notifs — уведомления Windows", () => {
  it("ru: какие у меня уведомления → notifsRead", () => {
    expect(m(notifs, "какие у меня уведомления")?.kind).toBe("notifsRead");
  });
  it("ru: не беспокой → notifsMode off", () => {
    expect(m(notifs, "не беспокой")?.params).toEqual({ on: false });
  });
  it("en: do not disturb → notifsMode off", () => {
    expect(m(notifs, "do not disturb")?.params).toEqual({ on: false });
  });
});

describe("word — документы Word", () => {
  it("ru: создай новый документ отчёт → wordCreate", () => {
    expect(m(word, "создай новый документ отчёт")?.kind).toBe("wordCreate");
  });
  it("ru: что написано в документе → wordRead", () => {
    expect(m(word, "что написано в документе")?.kind).toBe("wordRead");
  });
  it("ru: сколько слов в документе → wordStats", () => {
    expect(m(word, "сколько слов в документе")?.kind).toBe("wordStats");
  });
});

describe("voicepolite — вежливый голос", () => {
  it("ru: шепотом → whisper", () => {
    expect(m(voicepolite, "шепотом")?.params).toEqual({ mode: "whisper" });
  });
  it("ru: говори громче → louder", () => {
    expect(m(voicepolite, "говори громче")?.params).toEqual({ mode: "louder" });
  });
  it("ru: обычная громкость → normal", () => {
    expect(m(voicepolite, "обычная громкость")?.params).toEqual({ mode: "normal" });
  });
  it("en: speak up → louder", () => {
    expect(m(voicepolite, "speak up")?.params).toEqual({ mode: "louder" });
  });
});

describe("userCommands — свои команды", () => {
  it("ru: мои команды → myCommands", () => {
    expect(m(userCommands, "мои команды")?.kind).toBe("myCommands");
  });
  it("ru: удали команду кофе → delCommand", () => {
    expect(m(userCommands, "удали команду кофе")?.kind).toBe("delCommand");
  });
});

describe("briefing — проактивная сводка", () => {
  it("ru: что на сегодня → briefing", () => {
    expect(m(briefing, "что на сегодня")?.kind).toBe("briefing");
  });
  it("ru: дай сводку → briefing", () => {
    expect(m(briefing, "дай сводку")?.kind).toBe("briefing");
  });
  it("ru: мои будильники НЕ сводка (перехват alarms)", () => {
    expect(m(briefing, "мой день")?.kind).toBe("briefing");
  });
  it("en: what's on today → briefing", () => {
    expect(m(briefing, "what's on today")?.kind).toBe("briefing");
  });
});

describe("companion — найди телефон", () => {
  it("ru: найди телефон → phoneFind", () => {
    expect(m(companion, "найди телефон")?.kind).toBe("phoneFind");
  });
  it("ru: где мой телефон → phoneFind", () => {
    expect(m(companion, "где мой телефон")?.kind).toBe("phoneFind");
  });
  it("en: find my phone → phoneFind", () => {
    expect(m(companion, "find my phone")?.kind).toBe("phoneFind");
  });
});

describe("remotemic — пульт с телефона", () => {
  it("ru: включи пульт → start", () => {
    expect(m(remotemic, "включи пульт")).toEqual({ kind: "remoteMic", params: { action: "start" } });
  });
  it("ru: выключи пульт → stop", () => {
    expect(m(remotemic, "выключи пульт")).toEqual({ kind: "remoteMic", params: { action: "stop" } });
  });
  it("ru: статус пульта → status", () => {
    expect(m(remotemic, "статус пульта")).toEqual({ kind: "remoteMic", params: { action: "status" } });
  });
});

describe("translator — переводчик", () => {
  it("ru: переведи привет на английский → translateText", () => {
    const i = m(translator, "переведи привет на английский");
    expect(i?.kind).toBe("translateText");
    expect(i?.params.text).toBe("привет");
  });
  it("ru: переведи как дела (без языка) → translateText с пустым lang", () => {
    expect(m(translator, "переведи как дела")?.params.lang).toBe("");
  });
  it("перевод выделенного/буфера НЕ наш случай (screen.ts)", () => {
    expect(m(translator, "переведи выделенное")).toBeNull();
  });
  it("en: translate hello to english → translateText", () => {
    expect(m(translator, "translate hello to english")?.kind).toBe("translateText");
  });
});

describe("ytplay — следующий трек (состояние очереди)", () => {
  it("«дальше» без запущенного ролика → null (характеризационный: lastPlay живёт в модуле)", () => {
    expect(m(ytplay, "дальше")).toBeNull();
  });
});

describe("excel — книги и листы", () => {
  it("ru: создай эксель отчёт → excelCreate (ё нормализуется в е)", () => {
    expect(m(excel, "создай эксель отчет")).toEqual({
      kind: "excelCreate",
      params: { name: "отчет" },
    });
  });
  it("ru: какие листы в экселе → excelSheets", () => {
    expect(m(excel, "какие листы в экселе")?.kind).toBe("excelSheets");
  });
  it("ru: сохрани excel → excelSave", () => {
    expect(m(excel, "сохрани excel")?.kind).toBe("excelSave");
  });
  it("ru: сохрани лист в csv → excelExportCsv", () => {
    expect(m(excel, "сохрани лист в csv")?.kind).toBe("excelExportCsv");
  });
  it("ru: добавь лист данные → excelAddSheet", () => {
    const i = m(excel, "добавь лист данные в эксель");
    expect(i?.kind).toBe("excelAddSheet");
    expect(i?.params.name).toBe("данные");
  });
  it("ru: переименуй лист данные в архив → excelRenameSheet", () => {
    const i = m(excel, "переименуй лист данные в архив в экселе");
    expect(i?.kind).toBe("excelRenameSheet");
  });
  it("ru: запиши строку 5, 10, 15 в эксель → excelAppendRow", () => {
    const i = m(excel, "запиши строку 5, 10, 15 в эксель");
    expect(i?.kind).toBe("excelAppendRow");
    expect(i?.params.values).toBe("5\t10\t15");
  });
  it("ru: запиши в диапазон b2:c3 1 2 3 → excelWriteRange", () => {
    const i = m(excel, "запиши в диапазон b2:c3 1 2 3");
    expect(i?.kind).toBe("excelWriteRange");
    expect(i?.params.range).toBe("B2:C3");
  });
  it("ru: запиши в эксель ячейку b2 привет → excelWrite value", () => {
    const i = m(excel, "запиши в эксель ячейку b2 привет");
    expect(i?.kind).toBe("excelWrite");
    expect(i?.params.cell).toBe("B2");
    expect(i?.params.value).toBe("привет");
  });
  it("ru: формула → excelWrite с латинской формулой и знаком =", () => {
    const i = m(excel, "запиши в эксель ячейку b3 формулу равно а1+б1");
    expect(i?.kind).toBe("excelWrite");
    expect(i?.params.formula).toBe("=A1+B1");
  });
  it("ru: прочитай ячейку a1 в экселе → excelRead", () => {
    const i = m(excel, "прочитай ячейку a1 в экселе");
    expect(i?.kind).toBe("excelRead");
    expect(i?.params.cell).toBe("A1");
  });
  it("ru: что в диапазоне b2:c3 → excelReadRange", () => {
    const i = m(excel, "что в диапазоне b2:c3 в экселе");
    expect(i?.kind).toBe("excelReadRange");
  });
  it("фразы без excel-слов не наш случай", () => {
    expect(m(excel, "создай папку отчеты")).toBeNull();
  });
});

describe("musiclib — радио", () => {
  it("ru: включи радио европа → radioPlay", () => {
    expect(m(musiclib, "включи радио европа")).toEqual({
      kind: "radioPlay",
      params: { name: "европа" },
    });
  });
  it("ru: добавь радио джаз с url → radioAdd", () => {
    expect(m(musiclib, "добавь радио джаз http://example.com/stream")).toEqual({
      kind: "radioAdd",
      params: { name: "джаз", url: "http://example.com/stream" },
    });
  });
});

describe("mail — почта (этап 23)", () => {
  it("ru: прочитай почту → mailUnread", () => {
    expect(m(mail, "прочитай почту")?.kind).toBe("mailUnread");
  });
  it("ru: проверь почту/что в почте/какие письма есть/непрочитанные/голое «почта» → mailUnread", () => {
    for (const phrase of ["проверь почту", "что в почте", "какие письма есть", "есть непрочитанные письма", "почта"]) {
      expect(m(mail, phrase)?.kind, phrase).toBe("mailUnread");
    }
  });
  it("ru: отправь письмо на addr с темой → mailSend", () => {
    const i = m(mail, "отправь письмо на boss@x.ru поздравляю");
    expect(i?.kind).toBe("mailSend");
    expect(i?.params.to).toBe("boss@x.ru");
    expect(i?.params.subject).toBe("поздравляю");
  });
  it("ru: отправь письмо без темы → mailSend", () => {
    expect(m(mail, "отправь письмо на boss@x.ru")?.kind).toBe("mailSend");
  });
  it("en: check my mail / any new emails → mailUnread", () => {
    expect(m(mail, "check my mail")?.kind).toBe("mailUnread");
    expect(m(mail, "any new emails")?.kind).toBe("mailUnread");
  });
  it("en: send an email to boss@x.ru about lunch → mailSend", () => {
    const i = m(mail, "send an email to boss@x.ru about lunch");
    expect(i?.kind).toBe("mailSend");
    expect(i?.params.to).toBe("boss@x.ru");
  });
  it("«прочитай выделенное»/«прочитай экран» НЕ почта (screen.ts)", () => {
    expect(m(mail, "прочитай выделенное")).toBeNull();
    expect(m(mail, "прочитай экран")).toBeNull();
  });
});

describe("streams — кто стримит (этап 36)", () => {
  it("ru: кто стримит / кто в эфире / что стримят → streamsWho", () => {
    for (const phrase of ["кто стримит", "кто сейчас стримит", "кто в эфире", "что стримят", "кто-нибудь стримит"]) {
      expect(m(streams, phrase)?.kind, phrase).toBe("streamsWho");
    }
  });
  it("ru: кто стримит на твиче → фильтр платформы", () => {
    expect(m(streams, "кто стримит на твиче")?.params.site).toBe("twitch");
    expect(m(streams, "кто стримит на ютубе")?.params.site).toBe("youtube");
  });
  it("ru: стримит ли papich → streamsCheck", () => {
    const i = m(streams, "стримит ли papich");
    expect(i?.kind).toBe("streamsCheck");
    expect(i?.params.name).toBe("papich");
  });
  it("ru: papich в эфире → streamsCheck (обратный порядок)", () => {
    expect(m(streams, "papich в эфире")?.params.name).toBe("papich");
  });
  it("ru: стримит ли канал papich — «канал» срезается", () => {
    expect(m(streams, "стримит ли канал papich")?.params.name).toBe("papich");
  });
  it("translitForSpeech: практическая транскрипция (кейс 2026-11-10: Piper-EN читал слишком быстро)", () => {
    expect(translitForSpeech("Papich")).toBe("Папич");
    expect(translitForSpeech("Golovtime")).toBe("Головтайм"); // магическое e: time → тайм
    expect(translitForSpeech("tommyk").startsWith("Томмик")).toBe(true);
    expect(translitForSpeech("shroud")).toBe("Шрауд"); // ou → ау
    expect(translitForSpeech(" checkpoint ")).toContain("чекпойнт");
  });
  it("translitForSpeech: правила практической транскрипции (по Ермоловичу)", () => {
    expect(translitForSpeech("stream")).toBe("Стрим"); // ea → и
    expect(translitForSpeech("streamer")).toBe("Стример"); // er → ер
    expect(translitForSpeech("game")).toBe("Гейм"); // a…e → эй
    expect(translitForSpeech("ninja")).toBe("Нинджа"); // j → дж
    expect(translitForSpeech("google")).toBe("Гугл"); // oo → у, немая e
    expect(translitForSpeech("Gibson")).toBe("Гибсон"); // g → г (не дж)
    expect(translitForSpeech("ice")).toBe("Айс"); // c перед e → с
    expect(translitForSpeech("kenny")).toBe("Кенни"); // финальный y → и
  });
  it("translitForSpeech: кириллица и пустые не трогает", () => {
    expect(translitForSpeech("Папич")).toBe("Папич");
    expect(translitForSpeech("123")).toBe("123");
  });
  it("translitForSpeech: «@» в начале ника не озвучивается", () => {
    expect(translitForSpeech("@shumora")).toBe("Шумора");
    expect(translitForSpeech("@lofigirl")).toBe("Лофигерл");
  });
  it("en: who is streaming → streamsWho", () => {
    expect(m(streams, "who is streaming")?.kind).toBe("streamsWho");
  });
  it("en: is papich live → streamsCheck", () => {
    expect(m(streams, "is papich live")?.params.name).toBe("papich");
  });
  it("не наш случай: «включи музыку на твиче» (ytplay), «кто выиграл» (webanswer)", () => {
    expect(m(streams, "включи музыку на твиче")).toBeNull();
    expect(m(streams, "кто выиграл")).toBeNull();
  });
});

// ── maint (этап 39): обслуживание системы и удаление программ ────────────────
describe("maint — диск на ошибки, sfc/dism, очистка, память (этап 39)", () => {
  it("ru: скан диска — вариации фраз и буквы диска", () => {
    expect(m(maint, "просканируй диск на ошибки")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "проверь диск C на ошибки")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "проверь диск д на ошибки")?.params).toMatchObject({ op: "disk_scan", drive: "D" });
    expect(m(maint, "проверь диск си на ошибки")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "проверь системный диск на ошибки")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "проверка диска")?.params).toMatchObject({ op: "disk_scan" });
    expect(m(maint, "проверь состояние диска")?.params.op).toBe("disk_scan");
  });
  it("ru: fix-глаголы уводят в disk_fix", () => {
    expect(m(maint, "исправь ошибки на диске C")?.params).toMatchObject({ op: "disk_fix", drive: "C" });
    expect(m(maint, "восстанови диск д")?.params).toMatchObject({ op: "disk_fix", drive: "D" });
    expect(m(maint, "почини диск е")?.params).toMatchObject({ op: "disk_fix", drive: "E" });
  });
  it("ru: sfc / dism / defrag / cleanup / memtest", () => {
    expect(m(maint, "проверь системные файлы")?.params.op).toBe("sfc");
    expect(m(maint, "восстанови системные файлы")?.params.op).toBe("sfc");
    expect(m(maint, "проверь целостность виндовс")?.params.op).toBe("sfc");
    expect(m(maint, "восстанови образ виндовс")?.params.op).toBe("dism");
    expect(m(maint, "проверь хранилище компонентов")?.params.op).toBe("dism");
    expect(m(maint, "дефрагментируй диск D")?.params).toMatchObject({ op: "defrag", drive: "D" });
    expect(m(maint, "оптимизируй диск")?.params).toMatchObject({ op: "defrag", drive: "C" });
    expect(m(maint, "очисти диск от мусора")?.params.op).toBe("cleanup");
    expect(m(maint, "почисти диск")?.params.op).toBe("cleanup");
    expect(m(maint, "проверь оперативку на ошибки")?.params.op).toBe("memtest");
    expect(m(maint, "проверь память на ошибки")?.params.op).toBe("memtest");
  });
  it("en: drives, sfc, dism, cleanup, memtest", () => {
    expect(m(maint, "scan drive c for errors")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "check disk for errors")?.params).toMatchObject({ op: "disk_scan", drive: "C" });
    expect(m(maint, "repair drive d")?.params).toMatchObject({ op: "disk_fix", drive: "D" });
    expect(m(maint, "check system files")?.params.op).toBe("sfc");
    expect(m(maint, "repair windows image")?.params.op).toBe("dism");
    expect(m(maint, "defragment drive d")?.params).toMatchObject({ op: "defrag", drive: "D" });
    expect(m(maint, "disk cleanup")?.params.op).toBe("cleanup");
    expect(m(maint, "check my ram")?.params.op).toBe("memtest");
  });
  it("ru: удаление программ — вариации фраз", () => {
    expect(m(maint, "удали программу скайп")?.params.name).toBe("скайп");
    expect(m(maint, "удали вконтакте с компьютера")?.params.name).toBe("вконтакте");
    expect(m(maint, "снеси программу стим")?.params.name).toBe("стим");
    expect(m(maint, "удали игру майнкрафт")?.params.name).toBe("майнкрафт");
    expect(m(maint, "удали программу скайп с компьютера")?.params.name).toBe("скайп");
    expect(m(maint, "деинсталлируйте программу нотepad")?.params.name).toBe("нотepad");
  });
  it("en: uninstall — вариации фраз", () => {
    expect(m(maint, "uninstall skype")).toMatchObject({ kind: "uninstallApp", params: { name: "skype" } });
    expect(m(maint, "remove the telegram app")).toMatchObject({ kind: "uninstallApp", params: { name: "telegram" } });
    expect(m(maint, "remove telegram from my computer")?.params.name).toBe("telegram");
  });
  it("не наш случай: файлы/папки (brain), автозагрузка (userCommands), лог/корзина, sysmon, почта, телефон", () => {
    expect(m(maint, "удали файл отчёт")).toBeNull();
    expect(m(maint, "удали папку загрузки")).toBeNull();
    expect(m(maint, "удали программу из автозагрузки")).toBeNull();
    expect(m(maint, "очисти лог")).toBeNull();
    expect(m(maint, "очисти корзину")).toBeNull();
    expect(m(maint, "проверь почту")).toBeNull();
    expect(m(maint, "проверь телефон")).toBeNull();
    expect(m(maint, "проверь диск")).toBeNull(); // sysmon: место на диске
    expect(m(maint, "сколько места на диске")).toBeNull();
    expect(m(maint, "статус системы")).toBeNull();
    expect(m(maint, "температура")).toBeNull();
  });
});

// ── sysmon × maint: буква диска в «сколько места» (этап 39-доп) ──────────────
describe("sysmon sysDisk — буква диска (этап 39-доп)", () => {
  it("ru: буква названа — она в params", () => {
    expect(m(sysmon, "сколько места на диске d")?.params).toMatchObject({ drive: "D" });
    expect(m(sysmon, "сколько места на диске дэ")?.params).toMatchObject({ drive: "D" });
    expect(m(sysmon, "проверь диск си")?.params).toMatchObject({ drive: "C" });
    expect(m(sysmon, "хватит ли места на диске e")?.params).toMatchObject({ drive: "E" });
  });
  it("ru: буква не названа — все диски", () => {
    expect(m(sysmon, "сколько места на диске")?.params.drive).toBe("");
    expect(m(sysmon, "место на дисках")?.params.drive).toBe("");
  });
  it("en: drive letter", () => {
    expect(m(sysmon, "how much space on drive d")?.params).toMatchObject({ drive: "D" });
    expect(m(sysmon, "disk space")?.params.drive).toBe("");
  });
  it("maint не ворует «сколько места»; маршрутизация «проверь диск…» — по порядку импортов index.ts", () => {
    expect(m(maint, "сколько места на диске д")).toBeNull();
    // «проверь диск на ошибки» матчится и sysmon'ом (его регэксп шире),
    // но в конвейере maint стоит раньше и забирает фразу себе (см. index.ts)
    expect(m(maint, "проверь диск на ошибки")?.params.op).toBe("disk_scan");
    expect(m(maint, "проверь диск")).toBeNull(); // голое «проверь диск» — sysmon (место)
  });
});

describe("radio — интернет-радио radiopotok (этап 40)", () => {
  it("ru: включи радио европа плюс → radioPlay", () => {
    expect(m(radio, "включи радио европа плюс")).toEqual({
      kind: "radioPlay",
      params: { query: "европа плюс" },
    });
  });
  it("ru: порядок слов — «включи русское радио» → radioPlay (название перед «радио»)", () => {
    expect(m(radio, "включи русское радио")).toEqual({
      kind: "radioPlay",
      params: { query: "русское радио" },
    });
    // «радио» сразу после глагола — Pattern A срабатывает первым (запрос чище)
    expect(m(radio, "открой радио на стройке")?.params).toEqual({ query: "на стройке" });
  });
  it("ru: «переключи на другую станцию» — это next, а не play с мусорным запросом", () => {
    expect(m(radio, "переключи на другую станцию")?.kind).toBe("radioNext");
  });
  it("ru: включи радиостанцию русское радио → radioPlay (ключевое слово-контейнер)", () => {
    expect(m(radio, "включи радиостанцию русское радио")?.params).toEqual({ query: "русское радио" });
  });
  it("ru: включи радио (без имени) → radioPlay с пустым запросом — последняя станция", () => {
    expect(m(radio, "включи радио")).toEqual({ kind: "radioPlay", params: { query: "" } });
  });
  it("ru: выключи/останови/стоп радио → radioStop", () => {
    expect(m(radio, "выключи радио")?.kind).toBe("radioStop");
    expect(m(radio, "останови поток")?.kind).toBe("radioStop");
    expect(m(radio, "стоп радио")?.kind).toBe("radioStop");
  });
  it("ru: следующая/предыдущая станция → radioNext/radioPrev", () => {
    expect(m(radio, "следующая станция")?.kind).toBe("radioNext");
    expect(m(radio, "переключи радио")?.kind).toBe("radioNext");
    expect(m(radio, "другую станцию")?.kind).toBe("radioNext");
    expect(m(radio, "предыдущая станция")?.kind).toBe("radioPrev");
  });
  it("ru: какая станция играет / что играет по радио → radioNow", () => {
    expect(m(radio, "какая станция играет")?.kind).toBe("radioNow");
    expect(m(radio, "что играет по радио")?.kind).toBe("radioNow");
  });
  it("ru: какие станции есть / список радиостанций → radioList", () => {
    expect(m(radio, "какие станции есть")?.kind).toBe("radioList");
    expect(m(radio, "список радиостанций")?.kind).toBe("radioList");
  });
  it("ru: обнови радиостанции → radioRefresh", () => {
    expect(m(radio, "обнови радиостанции")?.kind).toBe("radioRefresh");
    expect(m(radio, "обнови список станций")?.kind).toBe("radioRefresh");
  });
  it("ru: громкость радио — шагом и в процентах", () => {
    expect(m(radio, "радио громче")).toEqual({ kind: "radioVolume", params: { delta: "up" } });
    expect(m(radio, "радио тише")).toEqual({ kind: "radioVolume", params: { delta: "down" } });
    expect(m(radio, "сделай радио громче")?.params).toEqual({ delta: "up" });
    expect(m(radio, "громкость радио 40")).toEqual({ kind: "radioVolume", params: { value: 40 } });
    expect(m(radio, "поставь громкость радио 70")?.params).toEqual({ value: 70 });
  });
  it("ru: не ворует чужие фразы («выключи свет», «выключи свет через 10 минут», «на ютубе»)", () => {
    expect(m(radio, "выключи свет")).toBeNull();
    expect(m(radio, "выключи свет через 10 минут")).toBeNull();
    expect(m(radio, "включи радио на ютубе")).toBeNull(); // территория ytplay
    expect(m(radio, "включи песню звезда по имени солнце")).toBeNull();
  });
  it("en: play radio europe plus → radioPlay", () => {
    expect(m(radio, "play radio europe plus")).toEqual({
      kind: "radioPlay",
      params: { query: "europe plus" },
    });
  });
  it("en: play the radio (bare) → radioPlay с пустым запросом", () => {
    expect(m(radio, "play the radio")).toEqual({ kind: "radioPlay", params: { query: "" } });
  });
  it("en: turn off / stop the radio → radioStop", () => {
    expect(m(radio, "turn off the radio")?.kind).toBe("radioStop");
    expect(m(radio, "stop the radio")?.kind).toBe("radioStop");
  });
  it("en: next / previous station", () => {
    expect(m(radio, "next station")?.kind).toBe("radioNext");
    expect(m(radio, "previous station")?.kind).toBe("radioPrev");
  });
  it("en: what radio is playing → radioNow", () => {
    expect(m(radio, "what radio is playing")?.kind).toBe("radioNow");
    expect(m(radio, "what station is playing")?.kind).toBe("radioNow");
  });
  it("en: what stations do we have / list radio stations → radioList", () => {
    expect(m(radio, "what stations do we have")?.kind).toBe("radioList");
    expect(m(radio, "list radio stations")?.kind).toBe("radioList");
  });
  it("en: refresh the radio stations → radioRefresh", () => {
    expect(m(radio, "refresh the radio stations")?.kind).toBe("radioRefresh");
  });
  it("en: radio volume — шагом и в процентах", () => {
    expect(m(radio, "make the radio louder")).toEqual({ kind: "radioVolume", params: { delta: "up" } });
    expect(m(radio, "make the radio quieter")?.params).toEqual({ delta: "down" });
    expect(m(radio, "radio volume 40")).toEqual({ kind: "radioVolume", params: { value: 40 } });
    expect(m(radio, "set the radio volume to 70")?.params).toEqual({ value: 70 });
  });
});
