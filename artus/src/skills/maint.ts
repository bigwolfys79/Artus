/**
 * Этап 39: системное обслуживание — whitelist-операции (диск на ошибки,
 * системные файлы, DISM, дефрагментация, очистка, память) и удаление программ.
 * Бэкенд maint.rs строит командные строки сам: op — enum, свободной
 * shell-строки нет (история диалога может быть отравлена через webAnswer).
 * Опасные операции всегда под ctx.askConfirm — решение о безопасности
 * за человеком, не за моделью. Строки удаления для uninstallApp берутся
 * ТОЛЬКО из свежего discovery (maint_apps_installed): аргументы key/ustr
 * от LLM не доверяем — повторный поиск по имени подтверждает ключ в реестре.
 * Максимальное логирование: maint:run / maint:done / maint:poll:*
 * / maint:discovery / maint:uninstall:* / maint:blocked / maint:notfound.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Intent } from "../brain";
import { L } from "../i18n";
import { registerSkill } from "./registry";
import type { Skill, SkillContext } from "./types";

// ── Типы бэкенда (snake_case поля — maint.rs отдаёт как есть) ────────────────

interface MaintStart { token: string; mode: string }

interface MaintStatus {
  running: boolean;
  done: boolean;
  ok: boolean;
  exit: number;
  output: string;
  marker: string;
  elapsed_sec: number;
  op: string;
}

interface MaintApp {
  name: string;
  kind: "msi" | "exe" | "uwp";
  key: string;
  ustr: string;
  qstr: string;
  machine: boolean;
  blocked: boolean;
}

/** Пауза poll — для тестов укорачивается. */
let POLL_MS = 5000;

/** Тестовый хук: ускорить poll до миллисекунд. */
export function setPollDelayForTest(ms: number): void {
  POLL_MS = Math.max(1, ms);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Буква диска для ОЗУЧКИ: Piper-ru читает одиночные латинские буквы как
 *  согласный звук («д», «ц» вместо «дэ», «цэ» — кейс 15.11.2026), поэтому в
 *  spoken-строки подставляем русское имя буквы. В чате остаются латинские «D:». */
export function driveSpoken(letter: string): string {
  const map: Record<string, string> = {
    A: "а", B: "бэ", C: "цэ", D: "дэ", E: "е", F: "эф", G: "гэ", H: "хэ",
    I: "и", J: "джи", K: "ка", L: "эль", M: "эм", N: "эн", O: "о", P: "пэ",
    Q: "ку", R: "эр", S: "эс", T: "тэ", U: "у", V: "вэ", W: "дабл ю",
    X: "экс", Y: "игрек", Z: "зэ",
  };
  const l = letter.trim().toUpperCase().slice(0, 1);
  return map[l] ?? l;
}

// ── Разбор фразы ─────────────────────────────────────────────────────────────

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

// Голосовые буквы диска: «диск си» / «диск дэ» / «диск э» (STT не слышит латиницу)
const VOICE_DRIVE: Record<string, string> = {
  "с": "C", "си": "C", "цэ": "C",
  "д": "D", "дэ": "D", "де": "D",
  "е": "E", "э": "E",
};

/** Буква диска из фразы: «диск C», «диск си», «системный диск», en «drive d».
 *  Общий с sysmon (sysDisk) — «сколько места на диске d» тоже понимает букву. */
export function parseDrive(t: string): string | null {
  const voice = t.match(/диск[а-яё]*\s+(си|цэ|дэ|де)(?![а-яё])/);
  if (voice) return VOICE_DRIVE[voice[1]];
  const lat = t.match(/диск[а-яё]*\s+([a-z])(?![a-zа-яё])/);
  if (lat) return lat[1].toUpperCase();
  const cyr = t.match(/диск[а-яё]*\s+([а-яё])(?![а-яё])/);
  if (cyr && VOICE_DRIVE[cyr[1]]) return VOICE_DRIVE[cyr[1]];
  if (/системн[а-яё]*\s*диск/.test(t)) return "C";
  const en = t.match(/(?:drive|disk)\s+([a-z])(?![a-z])/);
  if (en) return en[1].toUpperCase();
  return null;
}

// ── Тексты операций (replicas/confirm/лог — всё через L(), обе локали) ───────

/** Операции, меняющие систему: всегда спрашиваем подтверждение в exec,
 *  даже если модель не выставила confirm — безопасность не на модели.
 *  disk_fix НЕ здесь: прямой запрос исправления сначала запускает скан,
 *  и вопрос об устранении задаётся только при реальных ошибках
 *  (решение 15.11.2026). */
const DANGEROUS_OPS: ReadonlySet<string> = new Set(["sfc", "dism", "defrag"]);

interface OpTexts {
  confirm: string | null;
  start: string;
  spoken: string;
  log: string;
}

function opTexts(op: string, drive: string): OpTexts | null {
  const d = drive || "C";
  const ds = driveSpoken(d); // для озвучки: «дэ», «цэ» (Piper читает «D», «C» как согласные)
  switch (op) {
    case "disk_scan":
      return {
        confirm: null,
        start: L(
          `Запускаю проверку диска ${d} на ошибки — от минуты до десятков минут, сообщу по завершении.`,
          `Starting the drive ${d} scan — from a minute to tens of minutes, I'll report when done.`,
        ),
        spoken: L(`Проверяю диск ${ds}`, `Scanning drive ${d}`),
        log: L(`проверка диска ${d}`, `drive ${d} scan`),
      };
    case "disk_fix":
      return {
        confirm: L(
          `Исправить ошибки на диске ${d}? Появится запрос прав Windows; если том занят, проверка будет поставлена на перезагрузку.`,
          `Repair errors on drive ${d}? A Windows elevation prompt will appear; if the volume is busy, the check will be scheduled for the next reboot.`,
        ),
        start: L(`Запустил исправление ошибок на диске ${d}.`, `Started the drive ${d} repair.`),
        spoken: L(`Исправляю диск ${ds}`, `Repairing drive ${d}`),
        log: L(`исправление диска ${d}`, `drive ${d} repair`),
      };
    case "sfc":
      return {
        confirm: L(
          "Проверить и восстановить системные файлы (sfc /scannow)? Это займёт несколько минут, появится запрос прав Windows.",
          "Check and repair system files (sfc /scannow)? This takes a few minutes; a Windows elevation prompt will appear.",
        ),
        start: L("Запустил проверку системных файлов.", "Started the system files check."),
        spoken: L("Проверяю системные файлы", "Checking system files"),
        log: L("проверка системных файлов (sfc)", "system files check (sfc)"),
      };
    case "dism":
      return {
        confirm: L(
          "Восстановить образ Windows (DISM RestoreHealth)? Это может занять 10–30 минут, появится запрос прав Windows.",
          "Repair the Windows image (DISM RestoreHealth)? This may take 10–30 minutes; a Windows elevation prompt will appear.",
        ),
        start: L("Запустил восстановление образа Windows.", "Started the Windows image repair."),
        spoken: L("Восстанавливаю образ виндовс", "Repairing the Windows image"),
        log: L("восстановление образа Windows (DISM)", "Windows image repair (DISM)"),
      };
    case "defrag":
      return {
        confirm: L(`Дефрагментировать диск ${d}? Для SSD это оптимизация, займёт несколько минут.`, `Defragment drive ${d}? For an SSD it is a trim optimization; it takes a few minutes.`),
        start: L(`Запустил дефрагментацию диска ${d}.`, `Started the drive ${d} defragmentation.`),
        spoken: L(`Дефрагментирую диск ${ds}`, `Defragmenting drive ${d}`),
        log: L(`дефрагментация диска ${d}`, `drive ${d} defrag`),
      };
    case "cleanup":
      return {
        confirm: null,
        start: L("Открыл очистку диска — выберите, что удалять, в окне.", "Opened Disk Cleanup — choose what to remove in the window."),
        spoken: L("Открываю очистку диска", "Opening disk cleanup"),
        log: L("очистка диска (окно)", "disk cleanup (window)"),
      };
    case "memtest":
      return {
        confirm: null,
        start: L("Открыл проверку памяти Windows — она предложит перезагрузку для теста.", "Opened Windows Memory Diagnostic — it will offer a reboot for the test."),
        spoken: L("Открываю проверку памяти", "Opening the memory diagnostic"),
        log: L("проверка памяти (окно)", "memory check (window)"),
      };
    default:
      return null;
  }
}

// ── Скилл ────────────────────────────────────────────────────────────────────

// экспорт — для тестов match() (vitest, без Tauri)
export const skill: Skill = {
  id: "maint",
  get name() {
    return L("Обслуживание системы", "System maintenance");
  },
  get desc() {
    return L(
      "«проверь диск на ошибки», «проверь системные файлы», «очисти диск от мусора», «удали программу …»",
      "«check disk for errors», «check system files», «disk cleanup», «uninstall …»",
    );
  },

  match(text: string): Intent | null {
    const t = norm(text);

    // ── Удаление программ: «удали программу скайп», «удали вконтакте с компьютера» ──
    // «удали файл/папку» НЕ наш (brain.ts), автозагрузка — userCommands.
    if (!/автозагруз/.test(t) && !/(^|\s)(файл|папк)[а-яё]*(\s|$)/.test(t)) {
      let m =
        t.match(/^(?:удал|снес|деинсталлир|деинстал)[а-яё]*\s+(?:программу|приложение|игру|прогу)\s+(?:«|")?(.+?)(?:»|")?(?:\s+с\s+(?:компьютера|пк))?$/) ||
        t.match(/^(?:удал|снес|деинсталлир)[а-яё]*\s+(.+?)\s+с\s+(?:компьютера|пк)$/);
      if (m) {
        const name = m[1].replace(/программ[а-яё]*/g, " ").replace(/\s+/g, " ").trim();
        if (name) {
          return { kind: "uninstallApp", params: { name }, reply: L(`Ищу программу «${name}»`, `Looking for the program «${name}»`) };
        }
      }
      m = t.match(/^(?:uninstall|remove|delete)\s+(?:the\s+)?(?:(?:program|application|app|game)\s+)?["«]?([a-z0-9 .,_'-]+?)["»]?(?:\s+(?:program|application|app|game))?(?:\s+from\s+(?:my\s+|the\s+)?(?:computer|pc))?$/);
      if (m && !/\b(file|folder)\b/.test(m[1])) {
        const name = m[1].trim();
        if (name) {
          return { kind: "uninstallApp", params: { name }, reply: L(`Ищу программу «${name}»`, `Looking for the program «${name}»`) };
        }
      }
    }

    // ── Диск на ошибки: «проверь/просканируй/исправь … диск». Голое «проверь
    // диск» остаётся sysmon'у (место на диске) — нужны слова намерения.
    if (/диск/.test(t)) {
      const fix = /исправ|восстанов|полеч|чин|ремонт/.test(t);
      const scan = /ошибк|сканир|просканир|поверхност|smart|смар|проверка диска|провер[а-яё]*\s+состояни/.test(t);
      if (fix || scan) {
        const op = fix ? "disk_fix" : "disk_scan";
        const drive = parseDrive(t) ?? "C";
        return { kind: "runShell", params: { op, drive }, reply: "" };
      }
    }
    // en: «scan drive c for errors», «check disk», «repair drive d»
    if (/\b(scan|check|repair|fix)\b.*\b(disk|drive)\b|\b(disk|drive)\b[^.]*\berrors?\b/.test(t)) {
      const op = /\b(repair|fix)\b/.test(t) ? "disk_fix" : "disk_scan";
      const drive = parseDrive(t) ?? "C";
      return { kind: "runShell", params: { op, drive }, reply: "" };
    }

    // ── Системные файлы: «проверь/восстанови системные файлы», «целостность виндовс» ──
    if (/(системн[а-яё]*\s*файл|целостност)/.test(t) && /(провер|восстанов|скан|repair|check)/.test(t)) {
      return { kind: "runShell", params: { op: "sfc", drive: "" }, reply: "" };
    }
    if (/\b(check|verify|repair)\b.*\bsystem files\b|\bsfc\b/.test(t)) {
      return { kind: "runShell", params: { op: "sfc", drive: "" }, reply: "" };
    }

    // ── DISM: «восстанови образ виндовс», «хранилище компонентов» ──
    if (
      (/образ/.test(t) && /(виндовс|windows)/.test(t) && /(восстанов|провер)/.test(t)) ||
      /хранилищ[а-яё]*\s+компонент/.test(t) ||
      /\b(dism)\b/.test(t) ||
      /\brepair\b.*\bwindows image\b/.test(t)
    ) {
      return { kind: "runShell", params: { op: "dism", drive: "" }, reply: "" };
    }

    // ── Дефрагментация: «дефрагментируй диск D», «оптимизируй диск» ──
    if (/дефрагмент/.test(t) || /оптимизи[а-яё]*\s+диск/.test(t) || /\b(defragment|optimize)\b.*\b(disk|drive)\b/.test(t)) {
      const drive = parseDrive(t) ?? "C";
      return { kind: "runShell", params: { op: "defrag", drive }, reply: "" };
    }

    // ── Очистка диска: «очисти диск от мусора», «почисти диск» ──
    // журналы/чат/буфер/корзину/кэш не трогаем — это не про cleanmgr
    if (
      (/очист[а-яё]*\s+(?:диск|диски|мусор)|очистка диска|почист[а-яё]*\s+диск/.test(t) &&
        !/журнал|лог|чат|буфер|корзин|кэш|кеш|истори|заметк|парол/.test(t)) ||
      /\bdisk cleanup\b|\bclean ?up\b.*\b(disk|drive)\b|\bcleanmgr\b/.test(t)
    ) {
      return { kind: "runShell", params: { op: "cleanup", drive: "" }, reply: "" };
    }

    // ── Память: «проверь оперативку на ошибки» ──
    if (
      /(оператив|озу|\bram\b|память|memory)/.test(t) &&
      /(провер|тест|диагност|ошибк|check|test|diagnos)/.test(t) &&
      !/память диалога|память фактов|память действий/.test(t)
    ) {
      return { kind: "runShell", params: { op: "memtest", drive: "" }, reply: "" };
    }

    return null;
  },

  tools: [
    {
      sig: "runShell {op, drive?}",
      get desc() {
        return L(
          "операции обслуживания Windows: op = disk_scan (проверить диск на ошибки, ТОЛЬКО чтение, ничего не меняет) | disk_fix (ИСПРАВИТЬ ошибки диска, опасно, нужно подтверждение) | sfc (проверить и восстановить системные файлы, опасно) | dism (восстановить образ Windows, опасно) | defrag (дефрагментация диска, опасно) | cleanup (открыть очистку диска) | memtest (проверка оперативной памяти); drive — буква диска, по умолчанию C. Для «просканируй диск», «удали мусор с диска»",
          "Windows maintenance operations: op = disk_scan (check disk for errors, READ-ONLY, changes nothing) | disk_fix (REPAIR disk errors, dangerous, needs confirmation) | sfc (check and repair system files, dangerous) | dism (repair Windows image, dangerous) | defrag (defragment a drive, dangerous) | cleanup (open disk cleanup) | memtest (check RAM); drive — the drive letter, defaults to C",
        );
      },
    },
    {
      sig: "uninstallApp {name}",
      get desc() {
        return L(
          "удалить программу по названию (name — как в списке установленных); требует подтверждения пользователя. Только для установленных программ: файлы удаляются инструментом delete",
          "uninstall a program by name (name — as in the installed programs list); requires user confirmation. Only for installed programs: files are removed by the delete tool",
        );
      },
    },
  ],
  kinds: ["runShell", "uninstallApp"],

  async exec(intent: Intent, ctx: SkillContext): Promise<boolean> {
    if (intent.kind === "runShell") return execRunShell(intent, ctx);
    if (intent.kind === "uninstallApp") return execUninstall(intent, ctx);
    return false;
  },
};

// ── runShell: whitelist-операция обслуживания ────────────────────────────────

async function execRunShell(intent: Intent, ctx: SkillContext): Promise<boolean> {
  const op = String(intent.params.op ?? "").trim();
  const driveRaw = String(intent.params.drive ?? "C").trim().toUpperCase();
  const texts = opTexts(op, driveRaw);
  if (!texts) {
    ctx.logChat("artus", L(`Обслуживание: неизвестная операция «${op}»`, `Maintenance: unknown operation “${op}”`), false, "maint:badop");
    ctx.reply(L("Такую операцию обслуживания я не знаю.", "I don't know this maintenance operation."), "error");
    return true;
  }
  // безопасность не на модели: опасное всегда подтверждаем сами
  if (DANGEROUS_OPS.has(op)) {
    const ok = await ctx.askConfirm(texts.confirm ?? L("Подтвердить действие?", "Confirm the action?"));
    if (!ok) {
      ctx.logChat("artus", L(`Обслуживание: ${texts.log} отменено пользователем`, `Maintenance: ${texts.log} declined by the user`), true, "maint:run:declined");
      ctx.reply(L("Отменила, ничего не запускала.", "Declined, nothing was started."), "", L("Отменила", "Declined"));
      return true;
    }
  }
  ctx.typing(true);
  try {
    const d = driveRaw.slice(0, 1);
    // ── Прямой «исправь ошибки»: сначала скан для подтверждения, потом
    // устранение ТОЛЬКО если ошибки есть (решение 15.11.2026) ──
    if (op === "disk_fix") {
      const st = await invoke<MaintStart>("maint_run", { op: "disk_scan", drive: d });
      ctx.logChat("artus", L(`Обслуживание: ${texts.log} — сначала проверка диска ${d} (token ${st.token})`, `Maintenance: ${texts.log} — scanning drive ${d} first (token ${st.token})`), true, "maint:run");
      ctx.reply(
        L(`Сначала проверю диск ${d} на ошибки — если найдутся, предложу устранение.`, `First I'll scan drive ${d} — if errors are found, I'll offer to repair them.`),
        "ok",
        L(`Проверяю диск ${driveSpoken(d)} перед исправлением`, `Scanning drive ${d} first`),
      );
      void pollMaintenance(ctx, st.token, "disk_scan", texts.log, d, undefined, async (outcome) => {
        if (outcome === "errors") {
          await offerFixAfterScan(ctx, d, texts.log);
        } else if (outcome === "clean") {
          ctx.logChat("artus", L(`Обслуживание: чинить нечего — диск ${d} в норме`, `Maintenance: nothing to fix — drive ${d} is fine`), true, "maint:fix:noop");
          ctx.reply(L("Ошибок не обнаружено — чинить нечего.", "No errors found — nothing to fix."), "", L("Чинить нечего", "Nothing to fix"));
        }
      });
      return true;
    }
    const st = await invoke<MaintStart>("maint_run", { op, drive: d });
    ctx.logChat("artus", L(`Обслуживание: ${texts.log} запущено (token ${st.token})`, `Maintenance: ${texts.log} started (token ${st.token})`), true, "maint:run");
    if (st.mode === "launch") {
      // окно открыто — опрашивать нечего, результат «сразу»
      ctx.reply(texts.start, "ok", texts.spoken);
      return true;
    }
    ctx.reply(texts.start + " " + L("Сообщу по завершении.", "I'll report when it's done."), "ok", texts.spoken);
    void pollMaintenance(ctx, st.token, op, texts.log, d, undefined, async (outcome) => {
      // после скана с ошибками — сами предлагаем устранение (да/запусти/запускай)
      if (op === "disk_scan" && outcome === "errors") {
        await offerFixAfterScan(ctx, d, texts.log);
      }
    });
    return true;
  } catch (e) {
    ctx.logChat("artus", L(`Обслуживание: ${texts.log} не удалось запустить (${e})`, `Maintenance: ${texts.log} failed to start (${e})`), false, "maint:run");
    ctx.reply(String(e), "error");
    return true;
  } finally {
    ctx.typing(false);
  }
}

// ── Диалоговое устранение: скан нашёл ошибки → вопрос → исправление ──────────

/** Вопрос «устранить?» сразу после отчёта скана; «да/запусти/запускай» — фикс,
 *  «нет» — ничего (панель подтверждения сама отвечает «Отменил.»). */
async function offerFixAfterScan(ctx: SkillContext, drive: string, logLabel: string): Promise<void> {
  const d = drive || "C";
  ctx.logChat("artus", L(`Обслуживание: предлагаю устранение ошибок на диске ${d}`, `Maintenance: offering repair for drive ${d}`), true, "maint:fix:offer");
  const yes = await ctx.askConfirm(
    L(
      `Устранить ошибки на диске ${d}? Появится запрос прав Windows; если том занят — проверка поставится на перезагрузку.`,
      `Repair errors on drive ${d}? A Windows elevation prompt will appear; if the volume is busy, the check will be scheduled for reboot.`,
    ),
  );
  if (yes) {
    await startFixFlow(ctx, d, logLabel);
  } else {
    ctx.logChat("artus", L(`Обслуживание: устранение диска ${d} отклонено`, `Maintenance: repair of drive ${d} declined`), true, "maint:fix:offer:declined");
    // «Отменил.» уже в чате от панели подтверждения — не дублируем
  }
}

/** Запустить disk_fix и дождаться вердикта (новых вопросов не задаёт). */
async function startFixFlow(ctx: SkillContext, drive: string, logLabel: string): Promise<void> {
  const d = drive || "C";
  ctx.typing(true);
  try {
    const st = await invoke<MaintStart>("maint_run", { op: "disk_fix", drive: d.slice(0, 1) });
    ctx.logChat("artus", L(`Обслуживание: исправление диска ${d} запущено (token ${st.token})`, `Maintenance: repair of drive ${d} started (token ${st.token})`), true, "maint:run");
    ctx.reply(
      L(`Запустил исправление ошибок на диске ${d}.`, `Started the drive ${d} repair.`),
      "ok",
      L(`Исправляю диск ${driveSpoken(d)}`, `Repairing drive ${d}`),
    );
    void pollMaintenance(ctx, st.token, "disk_fix", logLabel, d, undefined);
    return;
  } catch (e) {
    ctx.logChat("artus", L(`Обслуживание: исправление диска ${d} не удалось запустить (${e})`, `Maintenance: repair of drive ${d} failed to start (${e})`), false, "maint:run");
    ctx.reply(String(e), "error");
    return;
  } finally {
    ctx.typing(false);
  }
}

// ── Фоновый poll: итог приходит в чат отдельным сообщением ───────────────────

async function pollMaintenance(
  ctx: SkillContext,
  token: string,
  op: string,
  logLabel: string,
  drive: string,
  fallback?: () => Promise<void>,
  after?: (outcome: string) => Promise<void> | void,
): Promise<void> {
  // 2 часа слежения; вотчер в Rust шлёт тост до 6 часов даже без опроса
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  try {
    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      const st = await invoke<MaintStatus>("maint_status", { token });
      if (st.done) {
        const outcome = reportDone(ctx, op, logLabel, st, drive, fallback);
        if (after) await after(outcome);
        return;
      }
    }
    ctx.logChat("artus", L(`Обслуживание: ${logLabel} — слежение остановлено после 2 часов, задача ещё идёт`, `Maintenance: ${logLabel} — stopped watching after 2 hours, the task is still running`), false, "maint:poll:timeout");
    ctx.reply(
      L("Задача обслуживания всё ещё выполняется — я перестал следить, проверьте позже.", "The maintenance task is still running — I stopped watching, check back later."),
      "",
    );
  } catch (e) {
    // окно закрыли или бэкенд ушёл — молча в журнал, чат мог уже не жить
    ctx.logChat("artus", L(`Обслуживание: ${logLabel} — слежение прервано (${e})`, `Maintenance: ${logLabel} — watching interrupted (${e})`), false, "maint:poll");
  }
}

// ── Вердикты диска: говорим ЧТО выяснилось, а не «готово» ────────────────────
// Вывод chkdsk распознаём в обеих локалях Windows; не совпало — честный
// фолбэк на прежний «готово (код N)» с хвостом вывода.

const DISK_CLEAN_RE = /found no problems|no further action|не обнаружила проблем|ошибок не (?:найдено|обнаружено)/i;
const DISK_ERRORS_RE = /errors? found|обнаружен[оы]? ошибк|ошибк[а-яё]* в файловой системе|run chkdsk|запустите chkdsk|с параметром \/f|the \/f \(fix\)/i;
const DISK_FIXED_RE = /made corrections|внесла исправления|исправила ошибки/i;
const DISK_SCHEDULED_RE = /next time the system restarts|при следующей перезагрузке|scheduled/i;
const BAD_SECTORS_RE = /(\d+)\s*(?:kb|кб)\s*(?:in\s+)?(?:bad\s+sectors|в поврежденных секторах)/i;

interface DiskVerdict { kind: "errors" | "clean" | "fixed" | "scheduled"; msg: string; spoken: string; log: string; withTail: boolean }

function diskVerdict(op: string, drive: string, st: MaintStatus): DiskVerdict | null {
  if (op !== "disk_scan" && op !== "disk_fix") return null;
  const d = drive || "C";
  const bad = st.output.match(BAD_SECTORS_RE);
  const badKb = bad ? parseInt(bad[1], 10) : 0;
  const sectorsNote = badKb > 0 ? L(` Повреждённых секторов: ${badKb} КБ.`, ` Bad sectors: ${badKb} KB.`) : "";
  const out = st.output;
  if (op === "disk_scan") {
    if (DISK_ERRORS_RE.test(out)) {
      // «запускать ли устранение» спрашиваем сразу после отчёта — инструкцию в текст не тащим
      return {
        kind: "errors",
        msg: L(`Проверка произведена — на диске ${d} есть ошибки.${sectorsNote}`, `The scan is complete — drive ${d} has errors.${sectorsNote}`),
        spoken: L("Проверка проведена, обнаружены ошибки", "The scan found errors"),
        log: L(`проверка диска ${d}: обнаружены ошибки`, `drive ${d} scan: errors found`),
        withTail: true,
      };
    }
    if (DISK_CLEAN_RE.test(out) || st.exit === 0) {
      return {
        kind: "clean",
        msg: L(`Проверка произведена — диск ${d} в норме.${sectorsNote}`, `The scan is complete — drive ${d} is fine.${sectorsNote}`),
        spoken: L("Проверка произведена, диск в норме", "The scan is complete, the disk is fine"),
        log: L(`проверка диска ${d}: диск в норме`, `drive ${d} scan: disk is fine`),
        withTail: false,
      };
    }
    return null;
  }
  // disk_fix
  if (DISK_SCHEDULED_RE.test(out)) {
    return {
      kind: "scheduled",
      msg: L(`Проверка диска ${d} поставлена на перезагрузку. Скажите «перезагрузи компьютер», когда будете готовы.`, `The drive ${d} check has been scheduled for reboot. Say «restart the computer» when you're ready.`),
      spoken: L("Проверка поставлена на перезагрузку", "The check has been scheduled for reboot"),
      log: L(`исправление диска ${d}: поставлено на перезагрузку`, `drive ${d} repair: scheduled for reboot`),
      withTail: true,
    };
  }
  if (DISK_FIXED_RE.test(out)) {
    return {
      kind: "fixed",
      msg: L(`Ошибки на диске ${d} исправлены — диск в норме.${sectorsNote}`, `Errors on drive ${d} have been repaired — the drive is fine.${sectorsNote}`),
      spoken: L("Ошибки исправлены, диск в норме", "Errors repaired, the disk is fine"),
      log: L(`исправление диска ${d}: ошибки исправлены`, `drive ${d} repair: errors fixed`),
      withTail: false,
    };
  }
  if (DISK_CLEAN_RE.test(out)) {
    return {
      kind: "clean",
      msg: L(`Проверка произведена — ошибок на диске ${d} не найдено.${sectorsNote}`, `The check is complete — no errors on drive ${d}.${sectorsNote}`),
      spoken: L("Проверка произведена, ошибок нет", "The check is complete, no errors"),
      log: L(`исправление диска ${d}: ошибок не найдено`, `drive ${d} repair: no errors`),
      withTail: false,
    };
  }
  return null;
}

/** Итог операции: вердикт по существу (для диска) или честный статус + хвост вывода.
 *  Возвращает исход — poll использует его для диалоговых продолжений. */
function reportDone(
  ctx: SkillContext,
  op: string,
  logLabel: string,
  st: MaintStatus,
  drive: string,
  fallback?: () => Promise<void>,
): string {
  if (st.marker === "uac_declined") {
    ctx.logChat("artus", L(`Обслуживание: ${logLabel} — запрос прав Windows отклонён`, `Maintenance: ${logLabel} — the elevation prompt was declined`), false, "maint:done");
    ctx.reply(L("Запрос прав Windows отклонён — операция не выполнялась.", "The Windows elevation prompt was declined — nothing was done."), "error");
    return "uac_declined";
  }
  const tail = st.output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-12)
    .join("\n")
    .slice(-1200);
  // диск — отвечаем вердиктом, а не «готово» (кейс приёмки 15.11.2026)
  const verdict = diskVerdict(op, drive, st);
  if (verdict) {
    ctx.logChat("artus", `${verdict.log} (exit ${st.exit}, ${Math.round(st.elapsed_sec / 60)} мин)`, true, "maint:done");
    ctx.reply(verdict.withTail && tail ? `${verdict.msg}\n${tail}` : verdict.msg, "ok", verdict.spoken);
    return verdict.kind;
  }
  if (st.ok) {
    ctx.logChat("artus", L(`Обслуживание: ${logLabel} — готово (exit ${st.exit}, ${Math.round(st.elapsed_sec / 60)} мин)`, `Maintenance: ${logLabel} — done (exit ${st.exit}, ${Math.round(st.elapsed_sec / 60)} min)`), true, "maint:done");
    const msg = L(`${logLabel}: готово (код ${st.exit}).`, `${logLabel}: done (exit code ${st.exit}).`);
    ctx.reply(tail ? `${msg}\n${tail}` : msg, "ok", L(`${logLabel} — готово`, `${logLabel} — done`));
    return "generic-ok";
  }
  ctx.logChat("artus", L(`Обслуживание: ${logLabel} — с ошибкой (exit ${st.exit}, marker ${st.marker || "нет"})`, `Maintenance: ${logLabel} — failed (exit ${st.exit}, marker ${st.marker || "none"})`), false, "maint:done");
  // winget не справился — падаем на родной деинсталлятор, если он известен
  if (st.marker === "winget_failed" && fallback) {
    void fallback().catch(() => undefined);
    return "fail";
  }
  ctx.reply(
    L(`${logLabel}: завершилось с ошибкой (код ${st.exit}).`, `${logLabel}: finished with an error (exit code ${st.exit}).`) + (tail ? `\n${tail}` : ""),
    "error",
  );
  return "fail";
}

// ── uninstallApp: удаление программы ─────────────────────────────────────────

async function execUninstall(intent: Intent, ctx: SkillContext): Promise<boolean> {
  const name = String(intent.params.name ?? "").trim().slice(0, 80);
  if (!name) {
    ctx.logChat("artus", "Обслуживание: удаление без названия программы", false, "maint:uninstall");
    ctx.reply(L("Скажите, какую программу удалить.", "Say which program to uninstall."), "error");
    return true;
  }
  ctx.typing(true);
  let apps: MaintApp[] = [];
  try {
    // строки удаления — только из свежего discovery: аргументы key/ustr от LLM
    // не доверяем (prompt injection), ключ подтверждается повторным поиском
    apps = await invoke<MaintApp[]>("maint_apps_installed", { query: name });
  } catch (e) {
    ctx.logChat("artus", L(`Обслуживание: поиск «${name}» не удался (${e})`, `Maintenance: search for «${name}» failed (${e})`), false, "maint:discovery");
    ctx.reply(String(e), "error");
    return true;
  } finally {
    ctx.typing(false);
  }
  ctx.logChat("artus", L(`Обслуживание: «${name}» — кандидатов ${apps.length} (блок-лист ${apps.filter((a) => a.blocked).length})`, `Maintenance: «${name}» — ${apps.length} candidates (${apps.filter((a) => a.blocked).length} blocked)`), true, "maint:discovery");

  // ключ из параметров (наш же offerOptions) должен существовать в реестре
  const keyParam = String(intent.params.key ?? "");
  let entry: MaintApp | undefined;
  if (keyParam) {
    entry = apps.find((a) => a.key === keyParam && !a.blocked);
    if (!entry) {
      ctx.logChat("artus", L(`Обслуживание: ключ «${keyParam}» не подтвердился поиском`, `Maintenance: key “${keyParam}” was not confirmed by the lookup`), false, "maint:uninstall");
      ctx.reply(L("Программа не найдена в списке установленных — повторите команду.", "The program was not found in the installed list — please repeat the command."), "error");
      return true;
    }
  } else {
    const cand = apps.filter((a) => !a.blocked);
    if (apps.length > 0 && cand.length === 0) {
      ctx.logChat("artus", L(`Обслуживание: «${name}» — только системные компоненты`, `Maintenance: «${name}» — system components only`), false, "maint:blocked");
      ctx.reply(
        L(`«${name}» — системный компонент Windows, удалять его я не буду.`, `“${name}” is a Windows system component — I will not uninstall it.`),
        "error",
      );
      return true;
    }
    if (cand.length === 0) {
      ctx.logChat("artus", L(`Обслуживание: «${name}» не найдена`, `Maintenance: «${name}» not found`), false, "maint:notfound");
      const open = await ctx.askConfirm(
        L(`Программу «${name}» я не нашёл среди установленных. Открыть список программ Windows?`, `I could not find «${name}» among the installed programs. Open the Windows programs list?`),
      );
      if (open) {
        try {
          await invoke("maint_open_apps_page");
          ctx.logChat("artus", L("Обслуживание: открыл «Приложения» Windows", "Maintenance: opened the Windows apps list"), true, "maint:notfound");
          ctx.reply(L("Открыл список программ — найдите её там.", "Opened the programs list — find it there."), "ok", L("Открыл список программ", "Opened the programs list"));
        } catch (e) {
          ctx.reply(String(e), "error");
        }
      } else {
        ctx.logChat("artus", L("Обслуживание: открытие списка отклонено", "Maintenance: opening the list declined"), true, "maint:notfound");
      }
      return true;
    }
    if (cand.length === 1) {
      entry = cand[0];
    } else {
      // несколько кандидатов — выбор голосом/кликом (паттерн twitchPick)
      if (!ctx.offerOptions) {
        ctx.logChat("artus", L("Обслуживание: окно выбора недоступно", "Maintenance: the options window is unavailable"), false, "maint:discovery");
        ctx.reply(L("Нашёл несколько программ с таким именем — назовите её точнее.", "Found several programs with that name — be more specific."), "error");
        return true;
      }
      const short = cand.slice(0, 6);
      const labels = short.map((a, i) => `${i + 1}. ${a.name} (${modeLabel(a)})`);
      ctx.logChat("artus", L(`Обслуживание: «${name}» — предлагаю выбор из ${short.length}`, `Maintenance: «${name}» — offering ${short.length} options`), true, "maint:discovery");
      ctx.offerOptions(
        labels,
        short.map((a) => ({ kind: "uninstallApp", params: { name: a.name, key: a.key }, reply: "" }) as Intent),
      );
      return true;
    }
  }

  const mode = entry.kind === "msi" || (entry.kind === "exe" && entry.qstr) ? "quiet" : "window";
  const confirm =
    mode === "quiet"
      ? L(`Удалить «${entry.name}»? Удаление тихое, без окон, отменить его будет нельзя.`, `Uninstall «${entry.name}»? Quiet uninstall, no windows, it cannot be undone.`)
      : L(`Удалить «${entry.name}»? Открою окно его деинсталлятора — завершите удаление в нём.`, `Uninstall «${entry.name}»? I will open its uninstaller — finish the removal there.`);
  if (!(await ctx.askConfirm(confirm))) {
    ctx.logChat("artus", L(`Обслуживание: удаление «${entry.name}» отменено`, `Maintenance: uninstalling «${entry.name}» declined`), true, "maint:uninstall:declined");
    ctx.reply(L("Отменила, ничего не удалила.", "Declined, nothing was removed."), "", L("Отменила", "Declined"));
    return true;
  }
  ctx.typing(true);
  try {
    const st = await invoke<MaintStart>("maint_uninstall", {
      kind: entry.kind, key: entry.key, name: entry.name, ustr: entry.ustr, qstr: entry.qstr, machine: entry.machine, mode,
    });
    ctx.logChat("artus", L(`Обслуживание: удаление «${entry.name}» (${entry.kind}, ${mode}) запущено (token ${st.token})`, `Maintenance: uninstalling «${entry.name}» (${entry.kind}, ${mode}) started (token ${st.token})`), true, "maint:uninstall");
    if (mode === "window") {
      ctx.reply(
        L(`Открыл окно удаления «${entry.name}» — завершите удаление в нём.`, `Opened the uninstaller for «${entry.name}» — finish the removal there.`),
        "ok",
        L("Открыл окно удаления", "Opened the uninstaller window"),
      );
      return true;
    }
    ctx.reply(L(`Удаляю «${entry.name}» — сообщу по завершении.`, `Uninstalling «${entry.name}» — I'll report when done.`), "ok", L(`Удаляю ${entry.name}`, `Uninstalling ${entry.name}`));
    // winget-ветка: при неудаче падаем на родной деинсталлятор
    const wingetNoQuiet = entry.kind === "exe" && !entry.qstr;
    const fallback = wingetNoQuiet
      ? async () => {
          try {
            await invoke<MaintStart>("maint_uninstall", {
              kind: entry.kind, key: entry.key, name: entry.name, ustr: entry.ustr, qstr: entry.qstr, machine: entry.machine, mode: "window",
            });
            ctx.logChat("artus", L(`Обслуживание: «${entry.name}» — winget не справился, открыл окно деинсталлятора`, `Maintenance: «${entry.name}» — winget failed, opened the uninstaller window`), false, "maint:uninstall");
            ctx.reply(
              L("Тихое удаление не удалось — открыл окно деинсталлятора, завершите удаление в нём.", "The quiet uninstall failed — I opened the uninstaller window, finish the removal there."),
              "",
            );
          } catch (e) {
            ctx.logChat("artus", L(`Обслуживание: «${entry.name}» — оконный fallback не удался (${e})`, `Maintenance: «${entry.name}» — window fallback failed (${e})`), false, "maint:uninstall");
            ctx.reply(L("Тихое удаление не удалось, окно открыть тоже — попробуйте «параметры → приложения».", "The quiet uninstall failed and the window would not open — try Settings → Apps."), "error");
          }
        }
      : undefined;
    void pollMaintenance(ctx, st.token, "uninstall", L(`удаление «${entry.name}»`, `uninstall of «${entry.name}»`), "", fallback);
    return true;
  } catch (e) {
    ctx.logChat("artus", L(`Обслуживание: удаление «${entry.name}» не удалось (${e})`, `Maintenance: uninstalling «${entry.name}» failed (${e})`), false, "maint:uninstall");
    ctx.reply(String(e), "error");
    return true;
  } finally {
    ctx.typing(false);
  }
}

/** Подпись режима в списке кандидатов: тихо / окно. */
function modeLabel(a: MaintApp): string {
  const quiet = a.kind === "msi" || (a.kind === "exe" && a.qstr);
  return quiet ? L("тихо", "quiet") : L("окно", "window");
}

registerSkill(skill);
