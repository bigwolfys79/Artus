// Секреты (API-ключи, токены) — вне localStorage: хранятся на Rust-стороне,
// шифруются DPAPI под учётную запись пользователя. localStorage доступен
// любому скрипту окна; раньше sttKey/haToken лежали там в открытом виде.
import { invoke } from "@tauri-apps/api/core";

const NAMES = ["sttKey", "haToken", "mailPass", "twitchClientId", "twitchSecret"] as const;
export type SecretName = (typeof NAMES)[number];

const cache = new Map<string, string>();
let inited = false;

/** Загрузить секреты из Rust-хранилища и разово мигрировать из localStorage. */
export async function initSecrets(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const all = (await invoke("secret_get_all")) as Record<string, string>;
    for (const n of NAMES) {
      if (typeof all[n] === "string") cache.set(n, all[n]);
    }
  } catch {
    // секреты недоступны — работаем без ключей, не падаем
  }
  // разовая миграция: plaintext-ключи из localStorage переезжают в DPAPI-файл
  try {
    const raw = localStorage.getItem("artus.settings");
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      let changed = false;
      for (const n of NAMES) {
        const v = parsed[n];
        if (typeof v === "string" && v && !cache.get(n)) {
          cache.set(n, v);
          await invoke("secret_set", { name: n, value: v });
          changed = true;
        }
        if (parsed[n] !== undefined) {
          delete parsed[n];
          changed = true;
        }
      }
      if (changed) localStorage.setItem("artus.settings", JSON.stringify(parsed));
    }
  } catch {
    // ignore
  }
}

/** Текущее значение секрета (синхронно, из кэша после initSecrets). */
export function getSecret(name: SecretName): string {
  return cache.get(name) ?? "";
}

/** Сохранить секрет (в DPAPI-хранилище, не в localStorage). */
export async function setSecret(name: SecretName, value: string): Promise<void> {
  if (value) cache.set(name, value);
  else cache.delete(name);
  try {
    await invoke("secret_set", { name, value });
  } catch {
    // ignore — кэш сессии всё равно заполнен
  }
}
