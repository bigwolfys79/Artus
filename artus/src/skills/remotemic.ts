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

let unlisten: (() => void) | null = null;

async function start(ctx: SkillContext): Promise<void> {
  try {
    const st = await invoke<RemoteStatus & { urls?: { ip: string; url_with_token: string }[] }>("remote_start");
    if (st.running && st.url_with_token) {
      // QR приоритетно по VPN-адресу (100.x = Tailscale/ZeroTier): телефон
      // из любой сети подключится по нему; иначе — основной адрес
      const vpn = st.urls?.find((u) => u.ip.startsWith("100."));
      const link = vpn?.url_with_token ?? st.url_with_token;
      ctx.addMsg(
        "artus",
        [
          L(
            vpn ? "Пульт запущен. Наведите камеру телефона на QR (адрес VPN — работает из любой сети):" : "Пульт запущен. Наведите камеру телефона на QR:",
            vpn ? "The remote is up. Point your phone camera at the QR (VPN address — works from any network):" : "The remote is up. Point your phone camera at the QR:",
          ),
          link,
          "",
          L(
            "Первый раз: браузер предупредит о сертификате — «Дополнительно» → «Перейти на сайт» (сертификат само-подписанный, соединение зашифровано).",
            "First time: the browser will warn about the certificate — «Details» → «Proceed to site» (self-signed, the connection is still encrypted).",
          ),
          L("Зажмите 🎙 на странице — АРТУС услышит команду («Артус» говорить не нужно).", "Hold 🎙 on the page — ARTUS will hear the command (no need to say «Artus»)."),
        ].join("\n"),
        "ok",
      );
      // QR-код картинкой в чат — не нужно копировать длинную ссылку
      try {
        const svg = await invoke<string>("remote_qr", { data: link });
        const msg = ctx.addMsg("artus", "", "ok");
        const img = document.createElement("img");
        img.src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
        img.alt = "QR";
        img.className = "qr-img";
        msg.appendChild(img);
      } catch {
        // QR не построился — ссылка текстом уже в чате
      }
      ctx.reply("", "ok", L("Пульт запущен. QR в чате — отсканируйте телефоном", "The remote is up. Scan the QR in the chat with your phone"));
    }
  } catch (e) {
    ctx.reply(L(`Пульт не запустился: ${e}`, `The remote failed to start: ${e}`), "error");
  }
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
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
    // при повторном init отписываемся — иначе дубли строк в журнал
    unlisten?.();
    void listen<{ type: string; text?: string }>("remote", (e) => {
      if (e.payload.type === "log" && e.payload.text) {
        ctx.logChat("artus", e.payload.text, true, "пульт");
      }
    }).then((off) => {
      unlisten = off;
    });
  },
};

registerSkill(skill);
