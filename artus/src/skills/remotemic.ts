/**
 * Этап 10: пульт с телефона — телефон как беспроводной микрофон по LAN.
 * «включи пульт» поднимает HTTP-страницу + WebSocket (Rust: remote.rs);
 * звук с телефона подмешивается в общий тракт распознавания wake word.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface RemoteStatus { running: boolean; url: string; url_with_token: string }

let ctxRef: SkillContext | null = null;

async function start(ctx: SkillContext): Promise<void> {
  try {
    const st = await invoke<RemoteStatus>("remote_start");
    if (st.running && st.url_with_token) {
      ctx.addMsg(
        "artus",
        [
          L("Пульт запущен. Откройте на телефоне (в той же Wi-Fi сети):", "The remote is up. Open on your phone (on the same Wi-Fi network):"),
          st.url_with_token,
          "",
          L("Зажмите 🎙 на странице — АРТУС услышит команду («Артус» говорить не нужно).", "Hold 🎙 on the page — ARTUS will hear the command (no need to say «Artus»)."),
        ].join("\n"),
        "ok",
      );
      ctx.reply("", "ok", L("Пульт запущен. Ссылка в чате — откройте её на телефоне", "The remote is up. The link is in the chat — open it on your phone"));
    }
  } catch (e) {
    ctx.reply(L(`Пульт не запустился: ${e}`, `The remote failed to start: ${e}`), "error");
  }
}

const skill: Skill = {
  id: "remotemic",
  get name() { return L("Пульт с телефона", "Phone remote"); },
  get desc() {
    return L(
      "телефон как беспроводной микрофон по локальной сети",
      "your phone as a wireless microphone over the local network",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.,]+$/g, "").trim();
    if (/^(включи пульт|запусти пульт|пульт с телефона|открой пульт)$/.test(t)) {
      return { kind: "remoteMic", params: { action: "start" }, reply: "" };
    }
    if (/^(выключи пульт|останови пульт|закрой пульт)$/.test(t)) {
      return { kind: "remoteMic", params: { action: "stop" }, reply: "" };
    }
    if (/^(статус пульта|пульт работает|где пульт)$/.test(t)) {
      return { kind: "remoteMic", params: { action: "status" }, reply: "" };
    }
    return null;
  },

  tools: [
    {
      sig: "remoteMic {action}",
      get desc() {
        return L(
          "пульт с телефона: action = start (поднять сервер, ссылка в чате) | stop | status",
          "phone remote: action = start (start the server, link in the chat) | stop | status",
        );
      },
    },
  ],
  kinds: ["remoteMic"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    const action = String(intent.params.action ?? "status");
    if (action === "start") {
      await start(ctx);
      return true;
    }
    if (action === "stop") {
      await invoke("remote_stop");
      ctx.reply(L("Пульт остановил.", "Remote stopped."), "ok", L("Пульт остановил", "Remote stopped"));
      return true;
    }
    const st = await invoke<RemoteStatus>("remote_status");
    ctx.reply(
      st.running
        ? L(`Пульт работает: ${st.url_with_token}`, `The remote is running: ${st.url_with_token}`)
        : L("Пульт выключен. Скажите «включи пульт».", "The remote is off. Say «включи пульт» (turn on the remote)."),
      "",
    );
    return true;
  },

  init(ctx: SkillContext): void {
    ctxRef = ctx;
    void listen<{ type: string; text?: string }>("remote", (e) => {
      if (e.payload.type === "log" && e.payload.text) {
        ctx.logChat("artus", e.payload.text, true, "пульт");
      }
    });
  },
};

void ctxRef;

registerSkill(skill);
