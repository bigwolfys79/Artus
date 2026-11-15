<div align="center">

<img src="artus/src-tauri/icons/128x128@2x.png" width="128" alt="АРТУС">

# АРТУС

**Личный голосовой ассистент для Windows — офлайн-first, в духе Джарвиса.**

Управляйте компьютером голосом: программы, файлы, обслуживание Windows,
умный дом, почта, стримы и телефон — без облаков и без отправки речи наружу.

[![Release](https://img.shields.io/github/v/release/bigwolfys79/Artus?label=версия&color=orange)](https://github.com/bigwolfys79/Artus/releases/latest)
[![CI](https://github.com/bigwolfys79/Artus/actions/workflows/ci.yml/badge.svg)](https://github.com/bigwolfys79/Artus/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/Windows-10%2F11%20x64-blue)
![Offline](https://img.shields.io/badge/офлайн--first-без%20облаков-success)
![i18n](https://img.shields.io/badge/языки-ru%20%7C%20en-informational)

[Установка](#-установка) · [Голосовые команды](#-голосовые-команды) · [Возможности](#-возможности) · [Сборка](#-сборка-из-исходников) · [Архитектура](#-архитектура) · [EN](#artus--personal-voice-assistant-for-windows-english)

</div>

---

## 📦 Установка

Скачайте инсталлятор со страницы
[**Releases**](https://github.com/bigwolfys79/Artus/releases/latest):

| Файл | Для чего |
|---|---|
| `artus_<версия>_x64-setup.exe` | обычный установщик (NSIS) |
| `artus_<версия>_x64_en-US.msi` | MSI для системного развертывания |

| Требование | Минимум |
|---|---|
| ОС | Windows 10 / 11 x64 (WebView2 предустановлен) |
| Микрофон | любой — wake word «Артус» распознаётся локально |
| Диск | ~2 ГБ под модель умного режима (докачается при первом включении) |
| Интернет | не обязателен — только для опциональных сервисов |

После установки запуск — «АРТУС» из меню Пуск. Начните с фразы
**«что ты умеешь»** — покажет полный список возможностей.

## ⌨ Горячие клавиши (глобальные, меняются в ⚙)

| Сочетание | Действие |
|---|---|
| Ctrl+Alt+A | показать/скрыть окно АРТУС |
| Ctrl+Alt+M | приватный мьют (перестать слушать) |
| Ctrl+Alt+D | диктовка вкл/выкл — печать в любое активное окно |
| Ctrl+Alt+S | открыть настройки (⚙) |
| Ctrl+Alt+Q | показать/скрыть чат |

Если сочетание занято другой программой, АРТУС сообщит и подскажет свободное.

## 🗣 Голосовые команды

Всё через wake word: **«Артус, …»**. Примеры:

| Фраза | Что произойдёт |
|---|---|
| «открой стим» / «открой youtube.com» | запуск программы или сайта (нечёткий поиск) |
| «сколько места на диске d» | место на конкретном диске |
| «проверь диск C на ошибки» | проверка chkdsk + вердикт: «диск в норме» или «есть ошибки» |
| «исправь ошибки на диске C» | сначала проверка-подтверждение, потом устранение; «чинить нечего», если чисто |
| «удали программу скайп» | удаление с подтверждением (тихо или через деинсталлятор) |
| «напомни через 10 минут выключить плиту» | напоминание (переживает перезапуск) |
| «кто стримит» | Twitch + YouTube, озвучка первых трёх |
| «прочитай почту» | непрочитанные письма вслух |
| «включи свет на кухне» | умный дом (Home Assistant) |
| «найди в интернете …» | ответ из сети голосом, без браузера |
| «что ты умеешь» | полная справка |

Опасные действия (удаление, питание ПК, отправка письма) всегда требуют
подтверждения в чате — решение за человеком, не за моделью.

## ✨ Возможности

**🖥 Управление компьютером** — запуск программ и сайтов, громкость/яркость/медиа,
скриншоты и OCR экрана, процессы, питание (в том числе отложенное «выключи через час»).

**🛠 Обслуживание Windows** — проверка и исправление диска (с осмысленным
вердиктом, а не «готово»), системные файлы (sfc), DISM, дефрагментация,
очистка диска, проверка памяти, удаление программ. Через whitelist
фиксированных операций: свободных shell-строк нет, права — молча по политике
или через UAC.

**🧠 Умный режим** — незнакомые фразы и разговор через локальную LLM
(встроенный llama.cpp или Ollama): ~30 инструментов, structured outputs,
полностью офлайн. Модель подгружается по требованию.

**🎙 Голосовой тракт** — wake word «Артус», whisper.cpp, озвучка цепочкой
Silero → Piper → Edge → системный синтез; ночной шёпот, громкость голоса.

**🏠 Умный дом** — Home Assistant: свет, сцены, климат, сенсоры.

**📧 Почта** — IMAP-чтение вслух и SMTP-отправка с подтверждением.

**📺 Стримы** — «кто стримит» по списку каналов (Twitch Helix + YouTube).

**📱 Телефон-компаньон** (ADB) — звонки, SMS, скриншоты экрана, список
приложений, «найди телефон»; пульт — телефон как беспроводной микрофон
по Wi-Fi (HTTPS + токен).

**📄 Документы** — Word и Excel голосом (COM), библиотека документов с
локальным поиском (RAG), браузер: вкладки Chrome/Firefox, пересказ статьи.

**⏰ Память и рутина** — «запомни…», свои команды, цепочки шагов
(«найди отчёт, открой и сделай скриншот»), будильники и рутины по расписанию.

**🌍 Два языка** — русский и английский, переключение на лету.

## 🛠 Сборка из исходников

Требования: **Windows 10/11**, **Node.js 18+**, **Rust** (stable, MSVC toolchain).

```bash
git clone https://github.com/bigwolfys79/Artus.git
cd Artus/artus
npm install
npm run tauri dev      # режим разработки
npm test               # 296 фронтенд-тестов (vitest)
npm run tauri build    # инсталляторы NSIS + MSI в src-tauri/target/release/bundle
```

Rust-тесты: `cargo test` в `artus/src-tauri`. CI на каждый пуш гоняет
tsc + vitest + Rust-сборку.

## 🧩 Архитектура

```
artus/
├── index.html            # разметка оверлея и окон
├── src/                  # фронтенд (TypeScript, без фреймворка)
│   ├── main.ts           # чат, очередь фраз, bootstrap окон
│   ├── brain.ts          # мгновенные команды — правила и регулярки
│   ├── llm.ts            # умный режим: каталог инструментов, structured outputs
│   ├── skills/           # каждый навык — модуль: match() + tools + exec()
│   ├── tts.ts / stt.ts   # озвучка и распознавание
│   └── i18n.ts / help.ts # ru|en на лету; справка — единый источник
└── src-tauri/            # бэкенд (Rust, Tauri v2)
    └── src/
        ├── lib.rs        # регистрация команд и плагинов
        ├── hotkeys.rs    # единый реестр глобальных хоткеев
        └── *.rs          # ~35 модулей: pc, maint, mail, browser, streams, …
```

- **Каждая функция — отдельный skill-модуль** (реестр `skills/registry.ts`):
  матчеры фраз, инструменты для LLM и исполнители. Вкл/выкл галочками в ⚙,
  откат без пересборки.
- **Пользовательские навыки — TOML-файлами** в `%APPDATA%\com.bigwo.artus\skills\`
  (фразы-триггеры + цепочки шагов), перечитываются без пересборки.
- **Модель не обучается** — расширение возможностей = описание нового
  инструмента в каталоге; грамматика structured outputs физически не даёт
  модели вызвать несуществующее действие.

## 🔒 Приватность

- Распознавание речи, озвучка и LLM — **локально**; речь не покидает компьютер.
- API-ключи и токены — DPAPI-хранилище Windows (`secrets.rs`), не localStorage
  и не логи.
- Наружу ходят только явно включённые сервисы: погода/курсы, Twitch/YouTube,
  IMAP/SMTP, Home Assistant, ADB на ваш телефон.
- Пульт с телефона — HTTPS с само-подписанным сертификатом и 128-битным токеном.
- Каждая команда — в журнале («отчёт»), опасные — только после подтверждения.

## 📋 Статус

| Версия | Что добавлено |
|---|---|
| **1.3.0** | обслуживание Windows: диск, sfc/DISM, удаление программ — диалоги подтверждения, вердикты |
| 1.2.9 | мьют вкладок Firefox, YouTube-эфиры, озвучка ников |
| 1.2.x | закрытие вкладок стримов, гендер речи, почта, буфер, переводчик |

Планы: установщик TOML-навыков, детский режим, распознавание звуковых событий.

---

# ARTUS — personal voice assistant for Windows (English)

**ARTUS** is an offline-first voice assistant built with Tauri v2: voice
control of the PC, Windows maintenance, smart home, email, streams and phone —
no clouds, your speech never leaves the machine (online services are opt-in).

### Install

Grab an installer from [**Releases**](https://github.com/bigwolfys79/Artus/releases/latest):
`artus_<version>_x64-setup.exe` (NSIS) or the `.msi` for system-wide deploys.
Say **«что ты умеешь»** (“what can you do”) for the full command list.

### Highlights

- **Voice control** — launch apps/sites, volume/brightness/media, screenshots
  with OCR, delayed shutdown, processes, dictation into any window.
- **Windows maintenance (1.3.0)** — «проверь диск на ошибки» (chkdsk with a
  real verdict), «исправь ошибки» (scan-confirm-repair dialogue), sfc, DISM,
  defrag, disk cleanup, memory check, «удали программу …» — app uninstall via
  winget/MSI/native uninstaller. Dangerous ops are whitelist-only and always
  confirmed by the user.
- **Smart mode** — free-form phrases via a local LLM (built-in llama.cpp or
  Ollama), ~30 tools, structured outputs, fully offline.
- **Voice stack** — wake word «Артус», whisper.cpp STT, Silero → Piper → Edge
  → system TTS chain, night whisper mode.
- **Integrations** — Home Assistant, email (IMAP/SMTP), Twitch/YouTube “who is
  streaming”, phone over ADB + Wi-Fi microphone remote, Word/Excel by voice,
  document library RAG, browser tab control.
- **Memory & routines** — long-term facts, custom multi-step commands, alarms,
  scheduled routines; bilingual UI (ru/en) switchable at runtime.

### Build from source

Prerequisites: **Windows 10/11**, **Node.js 18+**, **Rust** (stable, MSVC).

```bash
cd artus
npm install
npm run tauri dev      # develop
npm test               # 296 frontend tests (vitest)
npm run tauri build    # NSIS + MSI installers
```

Rust backend tests: `cargo test` inside `artus/src-tauri`.

### Privacy

Speech recognition, TTS and the LLM run locally; your voice never leaves the
machine. Secrets live in Windows DPAPI storage (`secrets.rs`) — never in
localStorage or logs. Online services (weather, Twitch/YouTube, mail, Home
Assistant) are opt-in. The phone remote uses HTTPS with a self-signed
certificate and a 128-bit token. Every command is journaled; dangerous ones
require explicit confirmation.
