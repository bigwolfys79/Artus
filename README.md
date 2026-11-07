# АРТУС — личный голосовой ассистент для Windows

**АРТУС** — офлайн-ориентированный ассистент на Tauri v2: голосовое управление
компьютером, умный режим на локальной LLM, умный дом, почта, стримы и телефон —
без облаков и без отправки речи наружу (кроме явных онлайн-сервисов, которые
включаются в настройках).

---

## 📦 Установка

Скачайте инсталлятор со страницы
[Releases](https://github.com/bigwolfys79/Artus/releases):

- `artus_<версия>_x64-setup.exe` — обычный установщик (NSIS);
- `artus_<версия>_x64_en-US.msi` — MSI для системного развертывания.

После установки запуск — «АРТУС» из меню Пуск или `запуск-артус.bat`.

## ⌨ Горячие клавиши (глобальные, меняются в ⚙ → «Горячие клавиши»)

| Сочетание | Действие |
|---|---|
| Ctrl+Alt+A | показать/скрыть окно АРТУС |
| Ctrl+Alt+M | приватный мьют (перестать слушать) |
| Ctrl+Alt+D | диктовка вкл/выкл |
| Ctrl+Alt+S | открыть настройки (⚙) |
| Ctrl+Alt+Q | показать/скрыть чат |

Если сочетание занято другой программой, АРТУС сообщит об этом — свободное
можно выбрать в настройках. Реестр хоткеев целиком живёт в
`artus/src-tauri/src/hotkeys.rs`.

## ✨ Что умеет

- **Голосом**: запуск программ, громкость/яркость/медиа, скриншоты и OCR
  экрана, «выключи через час», поиск в интернете, dictate → печать в любое окно.
- **Голосовой движок**: wake word «Артус, …» (Whisper-совместимый API или
  локальный whisper-server), озвучка цепочкой Silero → Piper → Edge → системный.
- **Умный режим**: свободные фразы и диалог через локальную LLM (встроенный
  llama-server или Ollama), полностью офлайн.
- **Умный дом**: Home Assistant — свет, сцены, термостат, сенсоры.
- **Почта**: непрочитанные вслух, отправка письма голосом (с подтверждением).
- **Стримы**: «кто стримит» — Twitch Helix + YouTube, озвучка первых трёх.
- **Телефон** (ADB): звонки, SMS, скриншоты, «найди телефон», пульт — телефон
  как беспроводной микрофон по Wi-Fi (HTTPS + токен).
- **Документы**: Word и Excel голосом, поиск по библиотеке документов (RAG).
- **Браузер**: вкладки Chrome/Firefox, «что на странице», пересказ статьи.
- **Память и рутина**: «запомни…», свои команды, цепочки шагов, напоминания,
  будильники, рутина по расписанию.
- **Два языка интерфейса**: русский и английский, переключение на лету.

## 🛠 Сборка из исходников

Требования: **Windows 10/11**, **Node.js 18+**, **Rust** (stable, MSVC),
WebView2 (в Windows 10/11 уже есть).

```bash
cd artus
npm install
npm run tauri dev      # режим разработки
npm test               # фронтенд-тесты (vitest)
npm run tauri build    # инсталляторы NSIS + MSI в src-tauri/target/release/bundle
```

Тесты Rust-бэкенда: `cargo test` в `artus/src-tauri`.

## 📁 Структура

```
artus/
├── index.html            # разметка оверлея и окна настроек
├── src/                  # фронтенд (TypeScript, без фреймворка)
│   ├── main.ts           # чат, очередь фраз, настройки, bootsrap окон
│   ├── brain.ts          # матчинг команд ядра
│   ├── skills/           # модули-скиллы (почта, стримы, HA, …)
│   ├── tts.ts / stt.ts   # озвучка и распознавание
│   ├── i18n.ts / help.ts # ru|en и единый источник справки
│   └── ...               # ~30 файлов ядра и скиллов
└── src-tauri/            # бэкенд (Rust, Tauri v2)
    └── src/
        ├── lib.rs        # регистрация команд и плагинов
        ├── hotkeys.rs    # единый реестр глобальных хоткеев
        └── *.rs          # ~35 модулей: audio, mail, streams, phone, llm, …
```

## 🔒 Приватность

- API-ключи и токены хранятся в DPAPI-хранилище Windows (`src-tauri/src/secrets.rs`),
  не в localStorage и не в логах.
- Распознавание и синтез по умолчанию локальные; онлайн-сервисы (Edge TTS,
  OpenAI-совместимый STT, Twitch) включаются явно в настройках.
- Пульт с телефона работает по HTTPS с само-подписанным сертификатом и доступом
  только по 128-битному токену.

## 🧭 Правила разработки

Правила проекта (двуязычность ru|en, единый источник справки, граница
Rust↔TS, приёмка перед коммитом) — в [AGENTS.md](AGENTS.md).

---

# ARTUS — personal voice assistant for Windows (English)

**ARTUS** is an offline-first assistant built with Tauri v2: voice control of
the PC, a smart mode on a local LLM, smart home, email, streams and phone —
without clouds, without sending your voice anywhere (explicit online services
are opt-in in settings).

### Install

Grab an installer from the
[Releases](https://github.com/bigwolfys79/Artus/releases) page:
`artus_<version>_x64-setup.exe` (NSIS) or the `.msi` for system-wide deploys.

### Global hotkeys (rebindable in ⚙ → “Hotkeys”)

| Shortcut | Action |
|---|---|
| Ctrl+Alt+A | show/hide the ARTUS window |
| Ctrl+Alt+M | private mute (stop listening) |
| Ctrl+Alt+D | dictation on/off |
| Ctrl+Alt+S | open settings (⚙) |
| Ctrl+Alt+Q | show/hide the chat |

### Highlights

- Voice commands: launch apps, volume/brightness/media, screenshots + screen
  OCR, “shut down in an hour”, web search, dictation into any window.
- Voice stack: wake word “Artus, …” (Whisper-compatible API or local
  whisper-server), speech chain Silero → Piper → Edge → system voice.
- Smart mode: free-form phrases and dialogue via a local LLM (built-in
  llama-server or Ollama), fully offline.
- Smart home (Home Assistant), email read aloud + voice-send with
  confirmation, Twitch/YouTube “who is streaming”, phone over ADB, phone-as-
  microphone remote over Wi-Fi (HTTPS + token), Word/Excel by voice, document
  library search (RAG), browser tab control, reminders/alarms/routines,
  long-term memory, custom multi-step commands.
- Bilingual UI: Russian and English, switchable at runtime.

### Build from source

Prerequisites: **Windows 10/11**, **Node.js 18+**, **Rust** (stable, MSVC).

```bash
cd artus
npm install
npm run tauri dev      # develop
npm test               # frontend tests (vitest)
npm run tauri build    # NSIS + MSI installers
```

Rust backend tests: `cargo test` inside `artus/src-tauri`.

### Privacy

Secrets live in Windows DPAPI storage (`src-tauri/src/secrets.rs`) — never in
localStorage or logs. Speech recognition and synthesis are local by default;
online services are opt-in. The phone remote uses HTTPS with a self-signed
certificate and a 128-bit token.

See [AGENTS.md](AGENTS.md) for the project's development rules (ru|en
bilingual texts, single help source, Rust↔TS boundary, acceptance before
commit).
