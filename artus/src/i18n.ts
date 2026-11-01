/**
 * Локализация интерфейса и команд (этап 33): ru | en.
 * Подход — инлайн-пары L(ру, en) вместо словаря на 300+ ключей: пары лежат
 * рядом с местом использования, опечатки в ключах исключены. Журнальные
 * detail-теги технические и не переводятся (решение при плане 33).
 */

export type Lang = "ru" | "en";

const SETTINGS_KEY = "artus.settings";

let cache: { lang: Lang; at: number } | null = null;

/** Текущий язык интерфейса (настройка uiLang). Кэш 1 с — как в registry. */
export function getLang(): Lang {
  if (cache && Date.now() - cache.at < 1000) return cache.lang;
  let lang: Lang = "ru";
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as { uiLang?: Lang };
    if (s.uiLang === "en") lang = "en";
  } catch {
    // битые настройки — по умолчанию русский
  }
  cache = { lang, at: Date.now() };
  return lang;
}

export function resetLangCache(): void {
  cache = null;
}

/** Выбрать строку по текущему языку интерфейса. */
export function L(ru: string, en: string): string {
  return getLang() === "en" ? en : ru;
}
