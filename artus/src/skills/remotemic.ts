/**
 * Этап 10: пульт с телефона — телефон как беспроводной микрофон по LAN.
 * «включи пульт» поднимает HTTP-страницу + WebSocket (Rust: remote.rs);
 * звук с телефона подмешивается в общий тракт распознавания wake word.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Intent } from "../brain";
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
          "Пульт запущен. Откройте на телефоне (в той же Wi-Fi сети):",
          st.url_with_token,
          "",
          "Зажмите 🎙 на странице — АРТУС услышит команду («Артус» говорить не нужно).",
        ].join("\n"),
        "ok",
      );
      ctx.reply("", "ok", "Пульт запущен. Ссылка в чате — откройте её на телефоне");
    }
  } catch (e) {
    ctx.reply(`Пульт не запустился: ${e}`, "error");
  }
}

const skill: Skill = {
  id: "remotemic",
  name: "Пульт с телефона",
  desc: "телефон как беспроводной микрофон по локальной сети",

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
    { sig: "remoteMic {action}", desc: "пульт с телефона: action = start (поднять сервер, ссылка в чате) | stop | status" },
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
      ctx.reply("Пульт остановил.", "ok", "Пульт остановил");
      return true;
    }
    const st = await invoke<RemoteStatus>("remote_status");
    ctx.reply(
      st.running ? `Пульт работает: ${st.url_with_token}` : "Пульт выключен. Скажите «включи пульт».",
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
