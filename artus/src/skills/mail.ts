/**
 * Этап 23 (v1): почта — чтение непрочитанных вслух и отправка с подтверждением.
 * IMAP/SMTP на Rust (mail.rs); пароль приложения — в DPAPI-хранилище (mailPass).
 * Telegram (MTProto/Bot API) — подэтап B, отложен (решение 03.11.2026).
 * Отправка БЕЗ подтверждения невозможна: ctx.askConfirm перед каждым письмом.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { getSecret } from "../secrets";
import { speak } from "../tts";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

interface MailItem { from: string; subject: string; date: string; preview: string }

function cfg(ctx: SkillContext): { host: string; port: number; user: string; pass: string } | null {
  const host = (ctx.settings.mailHost ?? "").trim();
  const user = (ctx.settings.mailUser ?? "").trim();
  const pass = getSecret("mailPass").trim(); // пароль — из DPAPI-хранилища
  const port = Number(ctx.settings.mailPort) || 993;
  if (!host || !user || !pass) {
    ctx.logChat("artus", L("Почта: не настроена (нет сервера, логина или пароля)", "Email: not configured (no server, user or password)"), false, "mail:cfg");
    ctx.reply(L("Почта не настроена. Укажите IMAP/SMTP-сервер, логин и пароль приложения в ⚙.", "Email is not configured. Set the IMAP/SMTP server, user name and app password in ⚙."), "");
    return null;
  }
  return { host, port, user, pass };
}

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "mail",
  get name() { return L("Почта (IMAP/SMTP)", "Email (IMAP/SMTP)"); },
  get desc() {
    return L(
      "«прочитай почту», «отправь письмо …» — непрочитанные вслух; отправка только после подтверждения",
      "«check my mail», «send an email …» — unread read aloud; sending always asks for confirmation",
    );
  },

  match(text: string): Intent | null {
    const t = text.toLowerCase().replace(/ё/g, "е").replace(/[!.?]+$/g, "").trim();

    // чтение непрочитанных — ДО screen.ts («прочитай …» не должен уйти в выделенное)
    if (
      /^(?:прочитай|проверь|покажи|что)\s*(?:в\s+|в\s+моей\s+)?почт[а-яё]*$/.test(t) ||
      /^(?:какие|что)\s+(?:письма|непрочитанные)(?:\s+есть)?$/.test(t) ||
      /^(?:есть\s+)?непрочитанные\s+письма$/.test(t) ||
      /^почта$/.test(t) ||
      /^(?:check|read|open)(?: my)? (?:mail|email|inbox)$/.test(t) ||
      /^(?:any|what) (?:new |unread )?emails?$/.test(t)
    ) {
      return { kind: "mailUnread", params: {}, reply: L("Смотрю почту", "Checking the mail") };
    }

    // отправка: «отправь письмо на addr [про X | просто хвост = тема]»;
    // полная форма (тема+текст) — через LLM-инструмент mailSend
    let m = t.match(/^(?:отправь|напиши)\s+письмо\s+(?:на\s+)?([^\s]+@[^\s]+)(?:\s+(.+))?$/);
    if (m) {
      return {
        kind: "mailSend",
        params: { to: m[1], subject: (m[2] ?? "").trim() },
        reply: L("Письмо требует подтверждения", "The email needs confirmation"),
      };
    }
    m = t.match(/^send an? email to\s+([^\s]+@[^\s]+)(?:\s+(.+))?$/);
    if (m) {
      return {
        kind: "mailSend",
        params: { to: m[1], subject: (m[2] ?? "").trim() },
        reply: L("Письмо требует подтверждения", "The email needs confirmation"),
      };
    }
    return null;
  },

  tools: [
    {
      sig: "mailUnread {}",
      get desc() {
        return L(
          "прочитать непрочитанные письма (вслух): кто отправил, тема, превью. Без аргументов",
          "read unread emails aloud: sender, subject, preview. No arguments",
        );
      },
    },
    {
      sig: "mailSend {to, subject, body}",
      get desc() {
        return L(
          "отправить письмо: to — адрес получателя (обязательно с @), subject — тема, body — текст. Требует подтверждения пользователя",
          "send an email: to — recipient address (must contain @), subject — the subject, body — the text. Requires user confirmation",
        );
      },
    },
  ],
  kinds: ["mailUnread", "mailSend"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    const c = cfg(ctx);
    if (!c) return true;
    if (intent.kind === "mailUnread") {
      ctx.typing(true);
      // голосовое уведомление, затем статус «ИЩУ» (как в webanswer)
      void speak(L("Смотрю почту, подождите", "Checking the mail, one moment"), true);
      try {
        const items = await invoke<MailItem[]>("mail_unread", {
          host: c.host, port: c.port, user: c.user, pass: c.pass, limit: 5,
        });
        ctx.logChat("artus", L(`Почта: непрочитанных ${items.length}`, `Email: ${items.length} unread`), true, "mail:unread");
        if (!items.length) {
          ctx.reply(L("Непрочитанных писем нет.", "No unread emails."), "ok", L("Непрочитанных писем нет", "No unread emails"));
          return true;
        }
        const lines = items.map((it, i) => `${i + 1}. ${it.from} — ${it.subject || L("(без темы)", "(no subject)")}`);
        const chat = L(`Непрочитанных: ${items.length}:\n${lines.join("\n")}`, `${items.length} unread:\n${lines.join("\n")}`);
        // голосом — только первые три: кто и тема
        const spoken = items
          .slice(0, 3)
          .map((it) => `${it.from}${it.subject ? ` — ${it.subject}` : ""}`)
          .join(". ");
        ctx.addMsg("artus", chat, "ok");
        ctx.reply("", "ok", L(`Писем: ${items.length}. `, `${items.length} unread. `) + spoken);
      } catch (e) {
        ctx.logChat("artus", L(`Почта: не удалось (${e})`, `Email: failed (${e})`), false, "mail:unread");
        ctx.reply(String(e), "error");
      } finally {
        ctx.typing(false);
      }
      return true;
    }

    // mailSend: без подтверждения не отправляем никогда
    const to = String(intent.params.to ?? "").trim();
    const subject = String(intent.params.subject ?? "").trim() || L("(без темы)", "(no subject)");
    const body = String(intent.params.body ?? "").trim();
    if (!to.includes("@")) {
      ctx.reply(L("Нужен адрес получателя с @ — скажите, кому отправить.", "I need the recipient address with @ — say who to send it to."), "error");
      return true;
    }
    const ok = await ctx.askConfirm(
      L(`Отправить письмо на ${to} — «${subject}»${body ? `, текст: ${body.slice(0, 80)}` : ""}?`,
        `Send an email to ${to} — «${subject}»${body ? `, text: ${body.slice(0, 80)}` : ""}?`),
    );
    if (!ok) {
      ctx.logChat("artus", L(`Почта: отправка на ${to} отменена`, `Email: sending to ${to} declined`), true, "mail:send:declined");
      ctx.reply(L("Отменила, ничего не отправила.", "Declined, nothing was sent."), "", L("Отменила", "Declined"));
      return true;
    }
    ctx.typing(true);
    try {
      await invoke("mail_send", { host: c.host, port: c.port, user: c.user, pass: c.pass, to, subject: subject === L("(без темы)", "(no subject)") ? "" : subject, body });
      ctx.logChat("artus", L(`Почта: письмо отправлено на ${to}`, `Email: message sent to ${to}`), true, "mail:send");
      ctx.reply(L(`Письмо отправлено на ${to}.`, `The email was sent to ${to}.`), "ok", L("Письмо отправлено", "The email was sent"));
    } catch (e) {
      ctx.logChat("artus", L(`Почта: отправка не удалась (${e})`, `Email: send failed (${e})`), false, "mail:send");
      ctx.reply(String(e), "error");
    } finally {
      ctx.typing(false);
    }
    return true;
  },
};

registerSkill(skill);
