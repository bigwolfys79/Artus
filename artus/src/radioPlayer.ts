/**
 * Этап 40: плеер интернет-радио — HTMLAudio WebView2 поверх прямых
 * потоков каталога radiopotok.ru (mp3/aac), HLS-плейлисты (.m3u8) —
 * через hls.js (динамический импорт: ~40 станций из 1100, грузится
 * только когда выбрана такая). Единый аудиоэлемент на сессию:
 * «включи радио …» → play(), «выключи радио» → stop().
 * Громкость и последняя станция живут в localStorage (artus.radio.state);
 * во время озвучки АРТУС приглушает радио (ducking) — tts.ts шлёт
 * событие artus-speech {on: true|false}.
 */

const STATE_KEY = "artus.radio.state";
// Пока АРТУС говорит — радио на четверть громкости (ответ слышен поверх фона).
// Пока слушает команду после «Артус» — почти тишина: иначе радиоэфир слышен
// микрофоном и диктор «диктует» команды (приёмка 16.11, этап 41).
const DUCK_SPEECH = 0.25;
const DUCK_LISTEN = 0.08;
const PLAY_TIMEOUT = 15_000; // сек на «поток начался», иначе считаем станцию недоступной

interface NowPlaying { id: string; name: string; url: string }

interface PersistedState { volume: number; station: NowPlaying | null }

function loadState(): PersistedState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const s = JSON.parse(raw) as PersistedState;
      return { volume: clampVolume(Number(s.volume) || 0.8), station: s.station ?? null };
    }
  } catch {
    // битый стейт — работаем с дефолтами
  }
  return { volume: 0.8, station: null };
}

function clampVolume(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function saveState(): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ volume: volume, station: now } satisfies PersistedState));
  } catch {
    // квота — стейт не критичен
  }
}

let volume = loadState().volume;
let lastStation: NowPlaying | null = loadState().station;
let audio: HTMLAudioElement | null = null;
let hls: { destroy(): void } | null = null;
let now: NowPlaying | null = null;
let duckSpeech = false; // говорит АРТУС (tts.ts шлёт artus-speech)
let duckListen = false; // окно слушания после wake («Артус …»)
let listenTimer = 0;

/** Выбор потока из списка станции: прямая https-ссылка лучше всего
 *  (mp3/aac играют нативно), HLS (.m3u8) — последний вариант. */
export function pickStreamUrl(streams: string[]): string | null {
  const urls = streams.map((s) => (s ?? "").trim()).filter(Boolean);
  if (!urls.length) return null;
  const direct = urls.filter((u) => !u.includes(".m3u8"));
  const https = direct.find((u) => u.startsWith("https://"));
  if (https) return https;
  if (direct.length) return direct[0];
  return urls.find((u) => u.includes(".m3u8")) ?? urls[0];
}

function destroyHls(): void {
  if (hls) {
    hls.destroy();
    hls = null;
  }
}

function ensureAudio(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = "none";
    applyVolume();
  }
  return audio;
}

function applyVolume(): void {
  if (!audio) return;
  const factor = duckListen ? DUCK_LISTEN : duckSpeech ? DUCK_SPEECH : 1;
  audio.volume = clampVolume(volume * factor);
}

/** Приглушение на время озвучки АРТУСа (tts.ts шлёт artus-speech). */
function onSpeechEvent(e: Event): void {
  duckSpeech = Boolean((e as CustomEvent).detail?.on);
  applyVolume();
}
window.addEventListener("artus-speech", onSpeechEvent);

/** Wake-слово распознано: радио уходит на задний план, чтобы команду было
 *  слышно. Держим всё окно слушания (10 с + запас); нет команды за окно —
 *  громкость вернётся по таймеру, есть команда — duckListenDone(). */
export function duckWhileListening(): void {
  duckListen = true;
  applyVolume();
  window.clearTimeout(listenTimer);
  listenTimer = window.setTimeout(() => {
    duckListen = false;
    applyVolume();
  }, 12_000);
}

/** Команда получена — окно слушания закрыто; дальше на время ответа радио
 *  приглушит tts-приглушение, после ответа громкость вернётся сама. */
export function duckListenDone(): void {
  window.clearTimeout(listenTimer);
  if (duckListen) {
    duckListen = false;
    applyVolume();
  }
}

export function getVolume(): number {
  return volume;
}

export function setVolume(v: number): number {
  volume = clampVolume(v);
  applyVolume();
  saveState();
  return volume;
}

export function getNow(): NowPlaying | null {
  return now;
}

export function isPlaying(): boolean {
  return Boolean(audio && !audio.paused && now);
}

export function stop(): void {
  destroyHls();
  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    audio.onplaying = null;
    audio.pause();
    audio.removeAttribute("src"); // иначе поток продолжает качаться после pause()
    audio.load();
  }
  now = null;
  saveState();
}

/** Играть поток; resolve — когда реально началось воспроизведение,
 *  reject — ошибка/тишина за PLAY_TIMEOUT. */
export async function play(entry: { id?: string; name: string; url: string }): Promise<void> {
  stop();
  const a = ensureAudio();
  const station: NowPlaying = { id: entry.id ?? "", name: entry.name, url: entry.url };
  const started = new Promise<void>((resolve, reject) => {
    let done = false;
    const timer = window.setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error("timeout"));
    }, PLAY_TIMEOUT);
    a.onplaying = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      resolve();
    };
    a.onerror = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      reject(new Error("audio-error"));
    };
  });

  try {
    if (entry.url.includes(".m3u8")) {
      // HLS: hls.js тянет плейлист и сегменты через fetch (connect-src https: в CSP)
      const mod = await import("hls.js");
      const Hls = mod.default;
      if (Hls.isSupported()) {
        const h = new Hls({ maxBufferLength: 20, liveSyncDurationCount: 3 });
        hls = h;
        // фатальная ошибка HLS валит старт сразу — иначе ждать PLAY_TIMEOUT
        const fatal = new Promise<never>((_resolve, reject) => {
          h.on(Hls.Events.ERROR, (_e, data) => {
            if (data.fatal) reject(new Error(`hls-${data.details ?? "error"}`));
          });
        });
        h.loadSource(entry.url);
        h.attachMedia(a);
        // hls.js наполняет буфер, но стартует только по команде элемента:
        // без play() не наступит onplaying — таймаут при живом потоке
        // (реальный кейс: «Юмор FM» HLS, приёмка 16.11)
        void a.play().catch(() => {});
        await Promise.race([started, fatal]);
      } else {
        // WebView без MSE — пробуем нативно (вдруг поддерживается), ошибка уйдёт в started
        a.src = entry.url;
        void a.play().catch(() => {});
        await started;
      }
    } else {
      a.src = entry.url;
      void a.play().catch(() => {});
      await started;
    }
  } catch (e) {
    stop();
    throw e;
  }
  now = station;
  lastStation = station;
  saveState();
}

export function getLastStation(): NowPlaying | null {
  return lastStation;
}

// тесты: сброс состояния модуля между кейсами
export function resetForTest(): void {
  stop();
  now = null;
}
