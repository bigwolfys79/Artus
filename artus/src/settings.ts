export type TtsMode = "silero" | "piper" | "edge" | "off";
export type LlmMode = "off" | "on";
export type LlmEngine = "builtin" | "ollama";

export interface Settings {
  sttUrl: string;
  sttKey: string;
  phoneSerial: string;
  city: string;
  ttsMode: TtsMode;
  tts: boolean;
  neuralTts: boolean;
  piperVoice: string;
  wakeMode: boolean;
  llmMode: LlmMode;
  llmEngine: LlmEngine;
  llmModel: string;
  speechRate: number;
  speechVolume: number;
  /** Громкость шёпота («говори шёпотом») — настраивается ползунком в ⚙. */
  whisperVolume: number;
  speechVolumeMigrated: boolean;
  micDevice: string;
  sttModel: string;
  sttGpu: boolean;
  /** Этап 42: движок распознавания — whisper (универсальный) или gigaam (ru). */
  sttEngine: string;
  /** Этап 41: Silero VAD — в whisper идёт только речь (без тишины и музыки). */
  sttVad: boolean;
  sileroVoice: string;
  /** Перебивание голосом во время ответа (barge-in). */
  bargeIn: boolean;
  /** Ночной шёпот: авто-тихая озвучка с 22:00 до 8:00 (этап 18). */
  nightWhisper: boolean;
  /** Озвучивать новые уведомления Windows (этап 16). */
  notifsSpeak: boolean;
  /** Папка музыкальной библиотеки (этап 21); пусто = «Музыка» Windows. */
  musicDir: string;
  /** Умный дом Home Assistant: адрес сервера (этап 20). */
  haUrl: string;
  /** Long-lived access token HA (этап 20). В журнал не попадает. */
  haToken: string;
  /** Язык ответов (этап 32): пусто = русский; иначе англ. имя ("English"). */
  answerLang: string;
  /** Язык интерфейса и команд (этап 33): "ru" | "en". */
  uiLang: "ru" | "en";
  /** Почта (этап 23): IMAP/SMTP-сервер, порт, логин. Пароль — в secrets (mailPass). */
  mailHost: string;
  mailPort: number;
  mailUser: string;
  /** Стримы (этап 36): каналы через запятую. Twitch — логины, YouTube — UC…/@handle. */
  streamsTwitch: string;
  streamsYoutube: string;
  /** Глобальные хоткеи (работают из любого окна ОС): формат "ctrl+alt+s".
   *  Единый реестр — src-tauri/src/hotkeys.rs (id: window/mute/dictation/
   *  settings/chat). Пусто = хоткей выключен. Меняются в ⚙: клик по полю
   *  + нажатие сочетания. */
  hotkeyWindow: string;
  hotkeyMute: string;
  hotkeyDictation: string;
  hotkeySettings: string;
  hotkeyChat: string;
}

const BUILTIN_MODELS = [
  "qwen2.5-1.5b-instruct",
  "qwen3-4b-instruct-2507",
  "qwen2.5-3b-instruct",
];

const KEY = "artus.settings";

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s = { ...defaults(), ...JSON.parse(raw) } as Settings;
      // миграция со старого формата: выключенная озвучка → режим "off"
      if (!s.tts) s.ttsMode = "off";
      // разовая миграция громкости: дефолт 100% оказался слишком громким
      if (!s.speechVolumeMigrated) {
        s.speechVolume = 0.7;
        s.speechVolumeMigrated = true;
      }
      // миграция этапа 4: у встроенного движка только известные модели
      // (плюс пользовательские GGUF из папки моделей — их не трогаем)
      if (
        s.llmEngine !== "ollama" &&
        !BUILTIN_MODELS.includes(s.llmModel) &&
        !s.llmModel.startsWith("custom:")
      ) {
        s.llmModel = "qwen2.5-1.5b-instruct";
      }
      return s;
    }
  } catch {
    // ignore
  }
  return defaults();
}

function defaults(): Settings {
  return {
    sttUrl: "", sttKey: "", phoneSerial: "", city: "",
    ttsMode: "silero", tts: true, neuralTts: true,
    piperVoice: "ru_RU-denis-medium.onnx",
    wakeMode: false,
    llmMode: "off",
    llmEngine: "builtin",
    llmModel: "qwen2.5-1.5b-instruct",
    speechRate: 1,
    speechVolume: 0.7,
    whisperVolume: 0.2,
    speechVolumeMigrated: false,
    micDevice: "",
    sttModel: "small",
    sttGpu: true,
    sttEngine: "whisper", // этап 42: "whisper" | "gigaam"
    sttVad: true, // этап 41: Silero VAD — фильтр тишины/музыки перед whisper
    sileroVoice: "baya",
    bargeIn: true,
    nightWhisper: false,
    notifsSpeak: false,
    musicDir: "",
    haUrl: "",
    haToken: "",
    answerLang: "",
    uiLang: "ru",
    mailHost: "",
    mailPort: 993,
    mailUser: "",
    streamsTwitch: "",
    streamsYoutube: "",
    hotkeyWindow: "ctrl+alt+a",
    hotkeyMute: "ctrl+alt+m",
    hotkeyDictation: "ctrl+alt+d",
    hotkeySettings: "ctrl+alt+s",
    hotkeyChat: "ctrl+alt+q",
  };
}

export function saveSettings(s: Settings): void {
  // sttKey/haToken в localStorage больше не пишутся: они хранятся в Rust-хранилище
  // с DPAPI-шифрованием (src/secrets.ts) — localStorage доступен любому скрипту
  // окна. mailPass (этап 23) вообще не является полем Settings — сразу в secrets.
  const { sttKey: _sttKey, haToken: _haToken, ...persisted } = s;
  localStorage.setItem(KEY, JSON.stringify(persisted));
}
