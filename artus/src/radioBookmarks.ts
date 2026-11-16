/**
 * Радио-закладки пользователя («добавь радио <имя> <ссылка>») — общий стор.
 * Отдельный модуль, а не функции в musiclib: radio.ts (этап 40) играет
 * закладки как фолбэк каталога, и прямой импорт radio.ts → musiclib.ts
 * создавал циклическую загрузку — musiclib регистрировался в реестре РАНЬШЕ
 * radio (ES-модули выполняют зависимости до тела файла), и «включи радио …»
 * первым перехватывал musiclib с его «станций 0». Разорвали цикл — порядок
 * матчеров в index.ts снова означает порядок реестра.
 */

export interface RadioBookmark { name: string; url: string }

const RADIO_KEY = "artus.radio";

export function loadRadioBookmarks(): RadioBookmark[] {
  try {
    const raw = localStorage.getItem(RADIO_KEY);
    const list = raw ? (JSON.parse(raw) as RadioBookmark[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveRadioBookmarks(list: RadioBookmark[]): void {
  localStorage.setItem(RADIO_KEY, JSON.stringify(list));
}
