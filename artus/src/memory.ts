/**
 * Память выученных действий: 👍/👎 и голосовые «молодец/плохо».
 * Выученное (лайк) исполняется напрямую, без мозговых регулярок и модели.
 */

import { invoke } from "@tauri-apps/api/core";

export interface MemoryEntry {
  phrase: string;
  kind: string;
  params?: Record<string, string | number | boolean>;
  reply?: string;
  mark: "like" | "dislike";
  ts: number;
}

// Кэш чтения памяти: memoryLookup раньше делал invoke("memory_read") на каждую
// неизвестную фразу. TTL 2 секунды; запись/очистка сбрасывают кэш.
let allCache: { entries: MemoryEntry[]; at: number } | null = null;
const CACHE_TTL_MS = 2000;

export function memoryAdd(entry: MemoryEntry): Promise<void> {
  return invoke("memory_append", { entry }).then(() => {
    allCache = null;
  });
}

export function memoryAll(): Promise<MemoryEntry[]> {
  if (allCache && Date.now() - allCache.at < CACHE_TTL_MS) {
    return Promise.resolve(allCache.entries);
  }
  return invoke<MemoryEntry[]>("memory_read").then(
    (entries) => {
      allCache = { entries, at: Date.now() };
      return entries;
    },
    () => [],
  );
}

export function memoryClear(): Promise<void> {
  return invoke("memory_clear").then(() => {
    allCache = null;
  });
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[!.,?;:()]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lev(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m || !n) return m + n;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/**
 * Ищем выученное действие по фразе: точное совпадение, затем нечёткое
 * (порог зависит от длины). Только положительные записи, только действия —
 * заученные болтовни не подменяют разговор.
 */
export async function memoryLookup(phrase: string): Promise<MemoryEntry | null> {
  const p = norm(phrase);
  if (p.length < 4) return null;
  const all = await memoryAll();
  const positive = all.filter((e) => e.mark === "like" && e.kind !== "chat");
  if (!positive.length) return null;

  const exact = positive.find((e) => norm(e.phrase) === p);
  if (exact) return exact;

  const tol = p.length > 20 ? 3 : p.length > 10 ? 2 : 1;
  return positive.find((e) => lev(norm(e.phrase), p) <= tol) ?? null;
}
