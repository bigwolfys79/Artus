/**
 * Тесты гендера реплик: мужской голос — мужской род, женский — женский,
 * в ОБЕ стороны конвейера (artusVoice применяется ко всем репликам АРТУСА,
 * включая строки из Rust). Плюс аудит исходников: каждая женская форма
 * глагола в строках обязана быть покрыта словарём для мужского голоса,
 * иначе мужской голос говорит о себе в женском роде.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { artusVoice, isFemaleVoice, resetGenderCacheForTest } from "./gender";

const MALE = { ttsMode: "silero" as const, sileroVoice: "aidar" };
const FEMALE = { ttsMode: "silero" as const, sileroVoice: "baya" };

function withVoice(s: typeof MALE | typeof FEMALE): void {
  localStorage.setItem("artus.settings", JSON.stringify(s));
  resetGenderCacheForTest();
}

describe("isFemaleVoice — по выбранному голосу", () => {
  it("силер baya/xenia/kseniya — женский, aidar — мужской", () => {
    withVoice(FEMALE);
    expect(isFemaleVoice()).toBe(true);
    withVoice(MALE);
    expect(isFemaleVoice()).toBe(false);
  });
  it("piper irina — женский; edge/выключено — мужской", () => {
    withVoice({ ttsMode: "silero" as const, sileroVoice: "aidar" });
    localStorage.setItem("artus.settings", JSON.stringify({ ttsMode: "piper", piperVoice: "irina" }));
    resetGenderCacheForTest();
    expect(isFemaleVoice()).toBe(true);
    localStorage.setItem("artus.settings", JSON.stringify({ ttsMode: "off" }));
    resetGenderCacheForTest();
    expect(isFemaleVoice()).toBe(false);
  });
});

describe("женский голос: мужские формы в коде → женский род", () => {
  it("короткие «Не смог...» и возвратные «Остановился»", () => {
    withVoice(FEMALE);
    expect(artusVoice("Не смог открыть файл.")).toBe("Не смогла открыть файл.");
    expect(artusVoice("Остановился на шаге 1")).toBe("Остановилась на шаге 1");
  });
  it("правило -л→-ла для обычных глаголов", () => {
    withVoice(FEMALE);
    expect(artusVoice("Закрыл вкладку")).toBe("Закрыла вкладку");
    expect(artusVoice("нашёл 3 канала")).toBe("нашла 3 канала");
    expect(artusVoice("Скачал модель")).toBe("Скачала модель");
  });
  it("особые формы: полезен → полезна, готов → готова", () => {
    withVoice(FEMALE);
    expect(artusVoice("Чем могу быть полезен?")).toBe("Чем могу быть полезна?");
    expect(artusVoice("Я готов")).toBe("Я готова");
  });
  it("существительные на -л не портятся", () => {
    withVoice(FEMALE);
    expect(artusVoice("раздел «Стримы»")).toBe("раздел «Стримы»");
    expect(artusVoice("канал в журнале и файл на столе")).toBe("канал в журнале и файл на столе");
  });
});

describe("мужской голос: женские формы в коде → мужской род", () => {
  it("исторические женские реплики", () => {
    withVoice(MALE);
    expect(artusVoice("Вкладку Twitch закрыла.")).toBe("Вкладку Twitch закрыл.");
    expect(artusVoice("Нашёл несколько каналов")).toBe("Нашёл несколько каналов"); // уже мужская
  });
  it("аудит-дополнения: отправила/ввела/переключилась/смогла/кликнула", () => {
    withVoice(MALE);
    expect(artusVoice("Отправила")).toBe("Отправил");
    expect(artusVoice("Ввела текст")).toBe("Ввёл текст");
    expect(artusVoice("Переключилась на «twitch»")).toBe("Переключился на «twitch»");
    expect(artusVoice("Не смогла пересканировать")).toBe("Не смог пересканировать");
    expect(artusVoice("Кликнула по «кнопке»")).toBe("Кликнул по «кнопке»");
    expect(artusVoice("Остановилась на шаге 2")).toBe("Остановился на шаге 2");
  });
  it("род по СУЩЕСТВИТЕЛЬНОМУ не ломается (модель/Windows/очередь/фокус)", () => {
    withVoice(MALE);
    expect(artusVoice("Модель не ответила за 2 минуты")).toBe("Модель не ответила за 2 минуты");
    expect(artusVoice("модель вернула пусто")).toBe("модель вернула пусто");
    expect(artusVoice("Windows не дала вывести окно")).toBe("Windows не дала вывести окно");
    expect(artusVoice("Локальная очередь иссякла")).toBe("Локальная очередь иссякла");
    expect(artusVoice("геолокация не сработала")).toBe("геолокация не сработала");
    expect(artusVoice("фокус не переключился")).toBe("фокус не переключился");
    expect(artusVoice("Пульт не запустился")).toBe("Пульт не запустился");
  });
});

// ── Аудит исходников: каждая -ла/-лась форма в строках покрыта словарём ──────
// Слово из реплики, не попавшее в FEMALE_TO_MALE/NOT_VERB/ALLOW — мужской
// голос произнесёт его в женском роде. Добавляя реплику, добавь форму в
// словарь (если субъект — АРТУС) или в ALLOW (если род по существительному).
describe("аудит исходников — покрытие женских форм словарём", () => {
  // род по существительному: форма согласуется с subj, а не с АРТУСОМ
  const ALLOW = new Set([
    // существительные и их формы
    "сначала", "канала", "правила", "файла", "аудиофайла", "формула",
    "школа", "сила", "дело", "прошла",
    // субъект — не АРТУС (модель, Windows, очередь, геолокация, комментарий)
    "ответила", "вернула", "дала", "иссякла", "сработала", "зависала",
    // субъект — не АРТУС, мужской род (фокус/пульт/поток/хук/вызов/демон)
    "переключился", "запустился", "завершился", "установился",
    "удался", "поднялся", "открылся", "скачался", "остался",
    "зарегистрировался", "выбрался", "терялся",
    // этап 40: «сайт изменился?» — субъект «сайт» (каталог радио)
    "изменился",
  ]);

  function* walk(dir: string): Generator<string> {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) yield* walk(p);
      else if (/\.(ts|rs)$/.test(f) && !/\.test\.ts$/.test(f) && f !== "gender.ts") yield p;
    }
  }

  it("все -ла/-лась формы покрыты FEMALE_TO_MALE, NOT_VERB или ALLOW", () => {
    const gender = readFileSync(join("src", "gender.ts"), "utf8");
    const dict = (name: string): Set<string> =>
      new Set([...(gender.match(new RegExp(`const ${name}[^=]*= \\{([\\s\\S]*?)\\};`))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
    const f2m = dict("FEMALE_TO_MALE");
    const irregular = dict("IRREGULAR");
    const notVerb = new Set([...(gender.match(/const NOT_VERB = \[([\s\S]*?)\];/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]));

    const leaks: string[] = [];
    const files = [...walk("src"), ...walk(join("src-tauri", "src"))];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      const re = /"([^"\\\n]{2,})"|'([^'\\\n]{2,})'|`([^`\\]{2,})`/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const s = m[1] ?? m[2] ?? m[3] ?? "";
        for (const raw of s.matchAll(/[а-яёА-ЯЁ]+/g)) {
          const w = raw[0].toLowerCase();
          // «-ла» (женские формы и сущ.) — F2M/NOT_VERB/ALLOW;
          // «-лся» (возвратные, субъект АРТУС) — IRREGULAR/ALLOW
          if (/(?:ла)$/.test(w)) {
            if (!f2m.has(w) && !notVerb.has(w) && !ALLOW.has(w)) leaks.push(`${file}: ${w} — «${s.slice(0, 60)}»`);
          } else if (/(?:лся)$/.test(w)) {
            if (!irregular.has(w) && !ALLOW.has(w)) leaks.push(`${file}: ${w} — «${s.slice(0, 60)}»`);
          }
        }
      }
    }
    expect(leaks, `непокрытые формы (добавь в FEMALE_TO_MALE/NOT_VERB или ALLOW):\n${leaks.join("\n")}`).toEqual([]);
  });
});
