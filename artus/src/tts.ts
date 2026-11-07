import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadSettings } from "./settings";
import { setState } from "./core";
import { artusVoice } from "./gender";
import { dayToOrdinalNeuter, yearToRuGen } from "./ru-speech";
import { L } from "./i18n";

// Вспомогательные окна (настройки/справка) не озвучивают: раньше проверка
// шла по location.hash, которого у этих окон нет — они озвучивали реплики
// параллельно с главным окном (двойной голос).
const IS_AUX_WINDOW = ["settings", "help"].includes(getCurrentWindow().label);

let voice: SpeechSynthesisVoice | null = null;
let currentAudio: HTMLAudioElement | null = null;

function pickVoice(lang = "ru"): SpeechSynthesisVoice | null {
  const voices = speechSynthesis.getVoices();
  const pool = voices.filter((v) => v.lang.toLowerCase().startsWith(lang));
  if (lang !== "ru") return pool[0] ?? null; // не-русский: любой голос языка
  return (
    // предпочтение мужским русским голосам, чтобы fallback не отличался тембром
    pool.find((v) => /pavel|yuri|dmitri|male|мужск/i.test(v.name)) ??
    pool[0] ??
    null
  );
}

/** ISO-код системного голоса по англ. имени языка (этап 32).
 *  Единая мапа: используется и синтезом, и распознаванием (stt.ts). */
export const LANG_CODES: Record<string, string> = {
  English: "en", German: "de", French: "fr", Spanish: "es", Italian: "it",
  Chinese: "zh", Japanese: "ja", Korean: "ko", Turkish: "tr", Ukrainian: "uk",
  Polish: "pl", Portuguese: "pt", Czech: "cs", Arabic: "ar", Hindi: "hi",
  Belarusian: "be", Kazakh: "kk",
};

/** Язык ответов не русский → синтез цепочкой (silero/piper только ru)
 *  не годится: говорим системным голосом соответствующего языка. */
function isNonRu(lang: string): boolean {
  return Boolean(lang) && lang !== "Russian" && lang !== "ru" && lang !== "ru-RU";
}

/** Часть текста в основном латиница (переводы, коды, пути)? Silero — русский;
 *  английский берём голосом Piper (этап 34), при его отсутствии — системный. */
function needsSystemVoice(part: string): boolean {
  const cyr = (part.match(/[а-яё]/gi) ?? []).length;
  const lat = (part.match(/[a-z]/gi) ?? []).length;
  return lat > 0 && lat >= cyr;
}

/** Английский голос Piper (этап 34). ISO-коды — для системного голоса
 *  других языков (answerLang ≠ English/Russian). */
const PIPER_EN_VOICE = "en_US-ryan-medium.onnx";
let piperEnOk: boolean | null = null;

/** Piper-синтез латиницы: true — данные получены, false — нет голоса/ошибка. */
async function synthPiperEn(part: string, rate: number): Promise<string | null> {
  // (piperEnOk кэшируется до перезапуска; сбрасывается resetPiperEnCache)
  if (piperEnOk === false) return null;
  try {
    const dataUrl = await withTimeout(
      invoke<string>("piper_speak", { text: part, voice: PIPER_EN_VOICE, rate }),
      20_000,
      L("Piper (en) не ответил за 20 секунд", "Piper (en) did not respond within 20 seconds"),
    );
    piperEnOk = true;
    return dataUrl;
  } catch {
    if (piperEnOk === null) {
      piperEnOk = false; // голоса нет — больше не пробуем до перезапуска
      ttsLog(`Английский голос Piper (${PIPER_EN_VOICE}) недоступен — латиница пойдёт системным голосом`, true, "tts:routing");
    }
    return null;
  }
}

/** Голос Piper докачался в текущем сеансе — снимаем кэш «голоса нет»,
 *  чтобы латиница сразу пошла через Piper без перезапуска приложения. */
export function resetPiperEnCache(): void {
  if (piperEnOk === false) piperEnOk = null;
}

speechSynthesis.onvoiceschanged = () => {
  voice = pickVoice();
};

/** Последний рубеж — системный голос Windows (SAPI); lang — для не-русских ответов.
 *  `my` — токен озвучки: устаревший onend не должен сбрасывать статус «idle»
 *  посреди уже идущей новой озвучки. */
function speakLocal(text: string, rate: number, volume: number, langCode = "ru-RU", my = Number.NaN): Promise<void> {
  return new Promise((resolve) => {
    if (!speechSynthesis.getVoices().length) {
      ttsLog("Системная озвучка: список голосов пуст — Windows/WebView2 не отдал голоса", false, "tts:system");
    }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/https?:\/\/\S+/g, "ссылка"));
    const base = langCode.split("-")[0];
    const v = base === "ru" ? (voice ?? (voice = pickVoice())) : pickVoice(base);
    if (v) u.voice = v;
    u.lang = langCode;
    u.rate = 1.05 * rate;
    u.volume = Math.min(1, Math.max(0, volume));
    u.onstart = () => setState("speaking");
    u.onend = () => {
      if (my === speakToken) setState("idle");
      resolve();
    };
    u.onerror = (e) => {
      ttsLog(`Системная озвучка: ошибка синтеза (${(e as SpeechSynthesisErrorEvent).error ?? "unknown"}), голос: ${u.voice?.name ?? "по умолчанию"}, lang=${u.lang}`, false, "tts:system");
      if (my === speakToken) setState("idle");
      resolve();
    };
    ttsLog(`Системная озвучка: старт, голос: ${u.voice?.name ?? "по умолчанию"}, lang=${u.lang}`, true, "tts:system");
    speechSynthesis.speak(u);
  });
}

/** resolve зависящего воспроизведения — дергается из stopSpeaking(). */
let currentPlayResolve: (() => void) | null = null;

async function playDataUrl(dataUrl: string, volume: number, my: number): Promise<void> {
  // WAV (Silero/Piper) — системный вывод через WASAPI (audio.rs): аудиоэлемент
  // WebView2 отдавал тишину при валидном WAV (приёмка 01.11.2026).
  // MP3 (Edge) — через аудиоэлемент, как раньше.
  if (dataUrl.startsWith("data:audio/wav")) {
    setState("speaking");
    ttsLog(`Озвучка: вывод WAV через WASAPI, громкость ${volume.toFixed(2)}`, true, "tts:play");
    try {
      // Таймаут обязателен (как у прочих уровней озвучки): зависшее WASAPI-
      // воспроизведение не отпускало micPauseRelease — микрофон оставался
      // заглушённым, а статус «отвечаю» висел до конца сеанса
      await withTimeout(
        invoke("play_wav_data", { dataUrl, volume }),
        5 * 60_000,
        L("воспроизведение не завершилось за 5 минут", "playback did not finish within 5 minutes"),
      );
    } catch (e) {
      // страховка: гасим возможно живущий sink, чтобы микрофон точно отпустило
      void invoke("stop_wav").catch(() => {});
      throw e;
    } finally {
      ttsLog("Озвучка: воспроизведение закончилось", true, "tts:play");
      // завершение УСТАРЕВшей озвучки не сбрасывает статус новой
      if (my === speakToken) setState("idle");
    }
    return;
  }
  return playDataUrlElement(dataUrl, volume, my);
}

function playDataUrlElement(dataUrl: string, volume: number, my: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const audio = new Audio(dataUrl);
    audio.volume = Math.min(1, Math.max(0, volume));
    currentAudio = audio;
    currentPlayResolve = resolve;
    audio.onplay = () => {
      // ключевой датчик: началось ли РЕАЛЬНОЕ воспроизведение (если onplay
      // нет, а синтез есть — окно/WebView не отдаёт аудио, приёмка 01.11)
      ttsLog(`Озвучка: воспроизведение началось, громкость ${audio.volume.toFixed(2)}`, true, "tts:play");
      setState("speaking");
    };
    audio.onended = () => {
      if (currentAudio === audio) {
        currentAudio = null;
        currentPlayResolve = null;
      }
      ttsLog("Озвучка: воспроизведение закончилось", true, "tts:play");
      if (my === speakToken) setState("idle");
      resolve();
    };
    audio.onerror = () => {
      if (currentAudio === audio) {
        currentAudio = null;
        currentPlayResolve = null;
      }
      ttsLog("Озвучка: audio.onerror при воспроизведении синтеза", false, "tts:play");
      if (my === speakToken) setState("idle");
      reject(new Error(L("воспроизведение не удалось", "playback failed")));
    };
    audio.play().catch(reject);
  });
}

/**
 * Антиэхо: во время озвучки глушим голосовую активацию, чтобы АРТУС не
 * услышал сам себя. Счётчик, а не булев флаг: конкурентные speak() не
 * снимают глушение друг друга (старый speak() мог бы «открыть микрофон»
 * посреди новой озвучки — раньше это приводило к эху).
 */
let pauseCount = 0;

function micPauseAcquire(): void {
  pauseCount++;
  void invoke("stt_set_paused", { paused: true }).catch(() => {});
}

function micPauseRelease(): void {
  pauseCount = Math.max(0, pauseCount - 1);
  void invoke("stt_set_paused", { paused: pauseCount > 0 }).catch(() => {});
}

/** Принудительно открыть микрофон (stopSpeaking): зависшие озвучки не должны глушить навсегда. */
function micPauseForceRelease(): void {
  pauseCount = 0;
  void invoke("stt_set_paused", { paused: false }).catch(() => {});
}

/** Ограничение времени ожидания промиса — зависший движок не должен глушить микрофон вечно. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e); },
    );
  });
}

/** Токен текущей озвучки: новая команда speak() отменяет предыдущую. */
let speakToken = 0;

/** Диагностика озвучки в журнал (правило 2): до этого tts молчал в логах,
 *  и причину «не произнесло» было не установить (приёмка 01.11). */
function ttsLog(text: string, ok: boolean, detail: string): void {
  void invoke("log_command", { text, ok, kind: "artus", detail }).catch(() => {});
}

/**
 * Ночной шёпот (этап 18): если включён в ⚙, с 22:00 до 8:00 озвучка автоматически
 * не громче 0.35 — независимо от speechVolume. Одна запись в журнал за ночь
 * (не на каждую фразу): флаг сбрасывается при выходе из ночного окна.
 */
let nightLogged = false;
function effectiveVolume(s: ReturnType<typeof loadSettings>): number {
  const h = new Date().getHours();
  const night = s.nightWhisper && (h >= 22 || h < 8);
  if (!night) {
    nightLogged = false;
    return s.speechVolume;
  }
  const vol = Math.min(s.speechVolume, 0.35);
  if (!nightLogged) {
    nightLogged = true;
    void invoke("log_command", {
      text: `Ночной шёпот: говорю тише (${vol.toFixed(2)} вместо ${s.speechVolume.toFixed(2)})`,
      ok: true,
      kind: "artus",
      detail: "tts:nightwhisper",
    }).catch(() => {});
  }
  return vol;
}

/** Разбить текст на куски по предложениям (≤450 символов) — Silero лучше
 *  справляется с короткими фразами, и ответ начинает звучать раньше. */
function splitForSpeech(text: string, maxChars = 450, maxTotal = 8000): string[] {
  const cleanText = text.replace(/https?:\/\/\S+/g, "ссылка").replace(/\s+/g, " ").trim();
  if (!cleanText) return [];
  const sentences = cleanText.match(/[^.!?…]+[.!?…]*["»)]*\s*/g) ?? [cleanText];
  const parts: string[] = [];
  let cur = "";
  let total = 0;
  for (const s of sentences) {
    if (total + s.length > maxTotal) break;
    if (cur && cur.length + s.length > maxChars) {
      parts.push(cur.trim());
      total += cur.length;
      cur = "";
    }
    cur += s;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Синтез одной части цепочкой движков: silero → piper → edge → системный.
 *  Каждый уровень ограничен по времени: зависший движок передаёт эстафету следующему,
 *  иначе микрофон остался бы заглушенным навсегда. Цепочка НЕ зависит от ttsMode:
 *  выбранный режим определяет первый уровень, а упавший/отсутствующий всегда
 *  передаёт эстафету следующему (раньше silero-режим перескакивал сразу в системный,
 *  минуя piper и edge — вопреки докстрингу и пайплайну AGENTS.md). */
async function synthChain(text: string, s: ReturnType<typeof loadSettings>): Promise<string | null> {
  if (s.ttsMode === "silero" || s.ttsMode === "piper") {
    try {
      return await withTimeout(
        invoke<string>("silero_speak", { text, speaker: s.sileroVoice }),
        20_000,
        L("Silero не ответил за 20 секунд", "Silero did not respond within 20 seconds"),
      );
    } catch {
      // Silero не установлен или завис — пробуем Piper
    }
  }
  if (s.ttsMode === "piper" || s.ttsMode === "silero") {
    try {
      return await withTimeout(
        invoke<string>("piper_speak", { text, voice: s.piperVoice, rate: s.speechRate }),
        20_000,
        L("Piper не ответил за 20 секунд", "Piper did not respond within 20 seconds"),
      );
    } catch {
      // Piper недоступен — пробуем Edge
    }
  }
  if (s.ttsMode === "piper" || s.ttsMode === "edge" || s.ttsMode === "silero") {
    try {
      return await withTimeout(
        invoke<string>("tts_speak", { text, rate: s.speechRate }),
        15_000,
        L("Сетевой синтез не ответил за 15 секунд", "Network synthesis did not respond within 15 seconds"),
      );
    } catch {
      // нет сети/сервиса — говорим системно
    }
  }
  return null; // системный голос обрабатывается на месте
}

// Константы речевой нормализации — вынесены из speechNormalize,
// чтобы не пересоздавать RegExp на каждую озвучку
const MONTHS_ALT =
  "января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря";
const MONTHS_GAPS_RE = new RegExp(
  `(\\d{1,2})\\s*[-–]?\\s*(?:го|ого|е|ое)\\s+(${MONTHS_ALT})(?![а-яё])`, "gi");
const MONTHS_SPACE_RE = new RegExp(`(\\d{1,2})\\s+(${MONTHS_ALT})(?![а-яё])`, "gi");

/**
 * Речевая нормализация: TTS плохо читает счёт «0:2» (пауза на двоеточии)
 * и годы «2026» (поразрядно «2 0 2 6»). Только для голоса — текст в чате
 * остаётся как есть.
 */
function speechNormalize(t: string): string {
  // Русская нормализация («5:30» → «5 час 30 минут», месяцы, годы) применяется
  // ТОЛЬКО к тексту с кириллицей: в англоязычной озвучке она вставляла
  // русские слова («21 час 00 минут» вместо "9 pm")
  if (!/[а-яё]/i.test(t)) return t;
  return t
    // время 21:00 → «21 час 00 минут». Контекст счёта («выиграл 2:10»)
    // не превращаем в «2 час 10 минут» — там оставляем «2 10,»
    .replace(/(\d{1,2}):(\d{2})\b/g, (_m: string, h: string, mm: string, off: number, str: string) => {
      const before = str.slice(Math.max(0, off - 40), off).toLowerCase();
      if (/сч[её]т|матч|выиграл|победил|проиграл|счёту|счету/.test(before)) {
        return `${h} ${mm},`;
      }
      return `${h} час ${mm} минут`;
    })
    // счёт: 0:2 → «0 2,» — TTS: «ноль два» + естественная пауза-запятая
    .replace(/(\d)\s*[:;]\s*(\d)/g, "$1 $2,")
    // «2026 года» → «две тысячи двадцать шестого года»
    .replace(/(\d{4})\s*(года|году)/g, (_m, y: string, g: string) =>
      `${yearToRuGen(Number(y))} ${g}`)
    // «30.10.2026» / «30.10» → «тридцатого октября (две тысячи…)»
    .replace(/(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})\b/g, (_m, d: string, mo: string, y: string) =>
      `${dayToOrdinalNeuter(Number(d))} ${monthGen(Number(mo))} ${yearToRuGen(Number(y))}`)
    .replace(/(\d{1,2})[.\/](\d{1,2})\b(?!\.\d)/g, (_m, d: string, mo: string) =>
      `${dayToOrdinalNeuter(Number(d))} ${monthGen(Number(mo))}`)
    // «30-го октября» / «30 го октября» → «тридцатого октября»
    .replace(MONTHS_GAPS_RE,
      (_m, d: string, mon: string) => `${dayToOrdinalNeuter(Number(d))} ${mon.toLowerCase()}`)
    // «30 октября» → «тридцатое октября»
    .replace(MONTHS_SPACE_RE, (_m, d: string, mon: string) =>
      `${dayToOrdinalNeuter(Number(d))} ${mon.toLowerCase()}`);
}

/** Номер месяца (1–12) → родительный падеж («октября»). */
function monthGen(m: number): string {
  const gen = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
  ];
  return gen[(m - 1) % 12] ?? "";
}

/**
 * Озвучить ответ целиком: делим на предложения и читаем последовательно.
 * Цепочка по настройке ttsMode; каждый уровень при сбое передаёт следующему.
 */
export async function speak(text: string, force = false): Promise<void> {
  // окно настроек/справки не озвучивает: голос должен быть только у главного
  // окна, иначе реплики звучат параллельно из двух окон
  if (IS_AUX_WINDOW) return;
  const s = loadSettings();
  if (!force && (s.ttsMode === "off" || !s.tts)) return;
  stopSpeaking();
  const my = ++speakToken;
  micPauseAcquire();
  const parts = splitForSpeech(artusVoice(speechNormalize(text))); // женский голос → женский род
  if (!parts.length) {
    micPauseRelease();
    // нечего озвучивать — но статус «думаю/отвечаю» сбросить надо:
    // иначе он живёт до следующего колбэка onend, которого не будет
    if (my === speakToken) setState("idle");
    return;
  }
  const vol = effectiveVolume(s); // ночной шёпот (этап 18): 22:00–8:00 → ≤0.35
  const nonRu = isNonRu(s.answerLang); // этап 32: silero/piper только русские
  ttsLog(`Озвучка: частей ${parts.length}, режим ${s.ttsMode}, громкость ${vol.toFixed(2)}${nonRu ? `, язык ${s.answerLang}` : ""}`, true, "tts:start");
  try {
    for (const part of parts) {
      if (my !== speakToken) return; // начата новая озвучка — finally снимет глушение по счётчику
      // движок — по ЯЗЫКУ ТЕКСТА: кириллица → Silero, латиница → Piper-EN (этап 34)
      const latin = nonRu || needsSystemVoice(part);
      let dataUrl: string | null = null;
      if (latin) {
        dataUrl = await synthPiperEn(part, s.speechRate);
        if (!dataUrl) {
          ttsLog("Озвучка: латиница → системный голос (Piper en недоступен)", true, "tts:routing");
        }
      } else {
        dataUrl = await synthChain(part, s);
      }
      if (my !== speakToken) return;
      if (dataUrl) {
        ttsLog(`Озвучка: синтез ${dataUrl.length > 100_000 ? "large" : "ok"} (${dataUrl.length} b64), громкость ${vol.toFixed(2)}`, true, "tts:synth");
        await playDataUrl(dataUrl, vol, my);
      } else {
        // системный голос: код языка — по содержимому части и answerLang
        const code = latin
          ? (nonRu && LANG_CODES[s.answerLang]) || "en"
          : "ru-RU";
        await speakLocal(part, s.speechRate, vol, code, my);
      }
    }
  } finally {
    // снимаем глушение только если мы всё ещё актуальная озвучка:
    // устаревшую уже «отпустил» stopSpeaking() внутри новой speak()
    if (my === speakToken) micPauseRelease();
  }
}

export function stopSpeaking(): void {
  speakToken++;
  void invoke("stop_wav").catch(() => {}); // прервать WASAPI-воспроизведение (audio.rs)
  speechSynthesis.cancel();
  // resolve зависшего воспроизведения: audio.pause() не вызывает onended,
  // без этого await в speak() висел бы вечно (утечка промиса)
  const resolve = currentPlayResolve;
  currentPlayResolve = null;
  if (currentAudio) {
    currentAudio.onended = null;
    currentAudio.onerror = null;
    currentAudio.pause();
    currentAudio = null;
  }
  resolve?.();
  // озвучка прервана целиком — микрофон обязан снова слушаться,
  // даже если предыдущий speak() застрял в synthChain
  micPauseForceRelease();
}
