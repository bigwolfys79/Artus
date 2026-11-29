<div align="center">

<img src="artus/src-tauri/icons/128x128@2x.png" width="128" alt="ARTUS">

# ARTUS

**Your personal voice assistant for Windows — offline-first, Jarvis-style.**

Control your computer by voice: apps, files, Windows maintenance, smart home,
email, streams and your phone — no clouds, your speech never leaves the machine.

[![Release](https://img.shields.io/github/v/release/bigwolfys79/Artus?label=version&color=orange)](https://github.com/bigwolfys79/Artus/releases/latest)
[![CI](https://github.com/bigwolfys79/Artus/actions/workflows/ci.yml/badge.svg)](https://github.com/bigwolfys79/Artus/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/Windows-10%2F11%20x64-blue)
![Offline](https://img.shields.io/badge/offline--first-no%20clouds-success)
![i18n](https://img.shields.io/badge/languages-ru%20%7C%20en-informational)
![License](https://img.shields.io/badge/license-CC%20BY--NC--SA%204.0-red)

[Installation](#-installation) · [Voice commands](#-voice-commands) · [Features](#-features) · [Building](#-building-from-source) · [New skill](#-adding-a-feature-skill-module) · [Architecture](#-architecture) · [Privacy](#-privacy)

**English** | [Русский](README.md)

</div>

---

## 📦 Installation

Grab an installer from the
[**Releases**](https://github.com/bigwolfys79/Artus/releases/latest) page:

| File | Use |
|---|---|
| `artus_<version>_x64-setup.exe` | standard installer (NSIS) |
| `artus_<version>_x64_en-US.msi` | MSI for system-wide deployment |

| Requirement | Minimum |
|---|---|
| OS | Windows 10 / 11 x64 (WebView2 is preinstalled) |
| Microphone | any — the «Артус» wake word is recognized locally |
| Disk | ~2 GB for the smart-mode model (downloaded on first run) |
| Internet | not required — only for opt-in services |

After installation, launch ARTUS from the Start menu and start with
**«что ты умеешь»** ("what can you do") — it shows the full command list.

## ⌨ Hotkeys (global, rebindable in ⚙)

| Shortcut | Action |
|---|---|
| Ctrl+Alt+A | show/hide the ARTUS window |
| Ctrl+Alt+M | private mute (stop listening) |
| Ctrl+Alt+D | dictation on/off — types into any active window |
| Ctrl+Alt+S | open settings (⚙) |
| Ctrl+Alt+Q | show/hide the chat |

If a shortcut is taken by another program, ARTUS will tell you and suggest a
free one.

## 🗣 Voice commands

Everything goes through the wake word: **«Артус, …»**. Examples:

| Phrase | What happens |
|---|---|
| "open steam" / "open youtube.com" | launch an app or site (fuzzy matching) |
| "how much space on drive d" | free space on a specific drive |
| "check disk c for errors" | chkdsk scan + a real verdict: "drive is fine" or "errors found" |
| "repair drive c" | scan-confirmation first, then repair; "no errors — nothing to fix" if clean |
| "uninstall skype" | uninstall with confirmation (silent or via the native uninstaller) |
| "remind me to turn off the stove in 10 minutes" | reminder (survives a restart) |
| "who is streaming" | Twitch + YouTube, top three read aloud |
| "play radio europe plus" | internet radio in-app: 1100+ stations, fuzzy matching ("turn off the radio", "next station", "make the radio louder") |
| "check my mail" | unread emails read aloud |
| "turn on the kitchen light" | smart home (Home Assistant) |
| "find wireless headphones online" | web answer by voice, no browser needed |
| "what can you do" | the full command list |

Dangerous actions (deletion, PC power, sending email) always require
confirmation in the chat — the decision is the human's, not the model's.

## ✨ Features

**🖥 PC control** — launch apps and sites, volume/brightness/media, screenshots
with screen OCR, processes, power (including delayed "shut down in an hour").

**🛠 Windows maintenance** — disk check and repair (with a meaningful verdict,
not just "done"), system files (sfc), DISM, defragmentation, disk cleanup,
memory check, app uninstall. Backed by a whitelist of fixed operations:
no free-form shell commands; elevation follows your UAC policy or a prompt.

**🧠 Smart mode** — unknown phrases and conversation via a local LLM (built-in
llama.cpp or Ollama): ~30 tools, structured outputs, fully offline. The model
loads on demand.

**🎙 Voice stack** — wake word «Артус», whisper.cpp recognition, a
Silero → Piper → Edge → system synthesis chain; night whisper mode, voice volume.
Silero VAD cuts out silence and music — the recognizer only ever sees
speech, fewer false commands from radio and background noise; on «Артус …»
everything except ARTUS's voice is ducked until the command ends. The
recognition engine is switchable: Whisper or **GigaAM** (v2 — Russian,
Multilingual — Russian and English; ONNX Runtime, models download on switch).

**🏠 Smart home** — Home Assistant: lights, scenes, climate, sensors.

**📧 Email** — IMAP unread read aloud, SMTP sending with confirmation.

**📺 Streams** — "who is streaming" for your channel list (Twitch Helix + YouTube).

**📻 Radio** — "play radio …" from the radiopotok.ru catalog (1100+ stations): fuzzy
matching even by Russian declension, "next station", voice volume, auto-duck while
ARTUS speaks; "refresh the radio stations" — fresh catalog; "add radio … <link>" —
your own station.

**📱 Phone companion** (ADB) — calls, SMS drafts, screen captures, app list,
"find my phone"; the remote turns your phone into a wireless microphone over
Wi-Fi (HTTPS + token).

**📄 Documents** — Word and Excel by voice (COM), a document library with local
search (RAG), browser: Chrome/Firefox tabs, article summarization.

**⏰ Memory & routines** — "remember…", custom commands, multi-step chains
("find the report, open it and take a screenshot"), alarms and scheduled routines.

**🌍 Two languages** — Russian and English, switchable at runtime.

## 🛠 Building from source

Prerequisites: **Windows 10/11**, **Node.js 18+**, **Rust** (stable, MSVC toolchain).

```bash
git clone https://github.com/bigwolfys79/Artus.git
cd Artus/artus
npm install
npm run tauri dev      # development mode
npm test               # 296 frontend tests (vitest)
npm run tauri build    # NSIS + MSI installers in src-tauri/target/release/bundle
```

Rust tests and linting: `cargo test`, `cargo fmt && cargo clippy` in
`artus/src-tauri`; frontend type checking — `npx tsc --noEmit`. CI runs
tsc + vitest + the Rust build on every push.

## 🧩 Adding a feature (skill module)

1. **Frontend**: `src/skills/<id>.ts` — a module with `match()` (fast ru+en
   phrase matchers), `tools` (LLM tool-catalog entries), `exec()` (executors) —
   modeled on the neighbors (`sysmon.ts`, `mail.ts`). Registration = an import
   in `src/skills/index.ts` (order = matcher priority).
2. **Backend** (when Rust is needed): `src-tauri/src/<id>.rs` + registration
   in `lib.rs`. User-facing strings — via `tr!`/`trf!`.
3. **Phrases and help** — only through `L()` in both locales; the doc line
   goes into `src/help.ts` (single source for the chat and the help window).
4. **Safety**: dangerous actions — `ctx.askConfirm`; the model decides nothing
   on its own (whitelist, structured outputs with action enums).
5. **Tests**: matchers — `skills.test.ts`, exec branches with an invoke mock —
   `state.test.ts`. `ctx.logChat` in every branch — "silence in the journal on
   failure" counts as a bug.

## 🧩 Architecture

```
artus/
├── index.html            # markup for the overlay and windows
├── src/                  # frontend (TypeScript, no framework)
│   ├── main.ts           # chat, phrase queue, window bootstrap
│   ├── brain.ts          # instant commands — rules and regexes
│   ├── llm.ts            # smart mode: tool catalog, structured outputs
│   ├── skills/           # every feature is a module: match() + tools + exec()
│   ├── tts.ts / stt.ts   # speech synthesis and recognition
│   └── i18n.ts / help.ts # ru|en at runtime; help — single source of truth
└── src-tauri/            # backend (Rust, Tauri v2)
    └── src/
        ├── lib.rs        # command and plugin registration
        ├── hotkeys.rs    # single registry of global hotkeys
        └── *.rs          # ~35 modules: pc, maint, mail, browser, streams, …
```

- **Every feature is a separate skill module** (registry in
  `skills/registry.ts`): phrase matchers, LLM tools and executors. Toggle with
  checkboxes in ⚙, rollback without rebuilding.
- **User skills are TOML files** in `%APPDATA%\com.bigwo.artus\skills\`
  (trigger phrases + chains of existing tools), reloaded without a rebuild.
- **The model is never trained** — extending the assistant means describing a
  new tool in the catalog; structured-outputs grammar makes it physically
  impossible for the model to call a non-existent action.

## 🔒 Privacy

- Speech recognition, TTS and the LLM run **locally**; your voice never leaves
  the computer.
- API keys and tokens live in the Windows DPAPI store (`secrets.rs`) — never in
  localStorage or logs.
- Only explicitly enabled services go online: weather/currency, Twitch/YouTube,
  IMAP/SMTP, Home Assistant, ADB to your phone.
- The phone remote uses HTTPS with a self-signed certificate and a 128-bit token.
- Every command is journaled ("report"); dangerous ones require explicit
  confirmation.

## 📋 Status

| Version | What's new |
|---|---|
| **1.4.0** | voice-controlled radiopotok internet radio (1100+ stations, HLS), Silero VAD, GigaAM-v2/Multilingual engines, audio ducking during commands |
| 1.3.0 | Windows maintenance: disk check/repair, sfc/DISM, app uninstall — confirmation dialogues, real verdicts |
| 1.2.9 | Firefox tab mute, YouTube live streams, spoken nicknames |
| 1.2.x | stream tab closing, speech gender, email, clipboard, translator |

Roadmap: a TOML skill installer, kids mode, audio event recognition.

## 📄 License

A personal project. The code and documentation are distributed under the
non-commercial license [**CC BY-NC-SA 4.0**](LICENSE): free to use, copy,
modify and redistribute **with attribution**, **not for commercial purposes**,
and derivative works — only under the same license. Commercial use requires
separate permission from the author.
