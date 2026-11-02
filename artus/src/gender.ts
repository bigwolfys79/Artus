/**
 * Род реплик АРТУСА по выбранному голосу.
 * Женский голос (Силеро: baya/xenia/kseniya, Piper: irina) — отвечает
 * в женском роде: «скачала», «нашла», «готова». Мужской — как раньше.
 *
 * Преобразование — словарь нерегулярных форм + правило «-л → -ла» с чёрным
 * списком существительных (стол, панель…), чтобы не трогать чужие слова.
 */

import { loadSettings } from "./settings";

const FEMALE_SILERO = new Set(["baya", "xenia", "kseniya"]);
const FEMALE_PIPER_RE = /irina/i;

// Кэш с TTL: isFemaleVoice вызывает loadSettings() (JSON.parse localStorage)
// на каждое сообщение чата — настройка меняется редко.
let genderCache: { value: boolean; at: number } | null = null;

export function isFemaleVoice(): boolean {
  if (genderCache && Date.now() - genderCache.at < 1000) return genderCache.value;
  const s = loadSettings();
  let value: boolean;
  if (s.ttsMode === "silero") value = FEMALE_SILERO.has(s.sileroVoice);
  else if (s.ttsMode === "piper") value = FEMALE_PIPER_RE.test(s.piperVoice);
  else value = false; // edge (Джарвис) и «выключено» — мужской род
  genderCache = { value, at: Date.now() };
  return value;
}

// нерегулярные и особые формы
const IRREGULAR: Record<string, string> = {
  "нашёл": "нашла", "ушёл": "ушла", "зашёл": "зашла", "вошёл": "вошла",
  "прошёл": "прошла", "перешёл": "перешла", "сошёл": "сошла",
  "готов": "готова", "согласен": "согласна", "должен": "должна",
  "полезен": "полезна", "рад": "рада", "уверен": "уверена", "внимателен": "внимательна",
  "свободен": "свободна", "занят": "занята", "мог": "могла",
  "сделал": "сделала", "пересделал": "пересделала",
};

// существительные на -л, которые нельзя превращать в -ла
const NOT_VERB = new Set([
  "стол", "панель", "канал", "журнал", "вокзал", "фильм", "файл", "порт",
  "уровень", "случай", "минус", "балл", "бар", "зал", "шал", "базал",
  // частые существительные, которые правило -л→-ла портило:
  // «сериал» → «сериала», «финал» → «финала», «карнавал» → «карнавала»
  "сериал", "финал", "карнавал", "фестивал", "вокал", "символ", "ритуал",
  "функционал", "капитал", "идиал", "интервал", "кристалл", "морал",
]);

/** «запомнил и нашёл» → «запомнила и нашла» (только для женского голоса).
 *  ВАЖНО: (?![а-яё]), не \b — в JS \b не работает с кириллицей (этап 33). */
export function artusVoice(text: string): string {
  if (!text || !isFemaleVoice()) return text;
  return text.replace(/[а-яё]+(?:л|л[ао]?)(?![а-яё])/gi, (word) => {
    const low = word.toLowerCase();
    if (IRREGULAR[low]) {
      const rep = IRREGULAR[low];
      return word[0] === word[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep;
    }
    // прошедшее время: глагол заканчивается на -л/-лл перед концом слова
    if (/(?:ил|ал|ял|ыл|ел|ёл)л?$/.test(low) && low.length >= 6 && !NOT_VERB.has(low)) {
      return word + "а";
    }
    return word;
  });
}
