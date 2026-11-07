/**
 * Общие мелкие утилиты фронтенда. Раньше withTimeout/lev существовали
 * в 3–4 дословных копиях (tts/llm/browser/screen, userCommands/tomlSkills) —
 * правки приходилось вносить в каждом месте.
 */

/** Ограничение времени ожидания промиса: зависший движок/сеть не подвешивает
 *  вызвавший поток навсегда. Отменить сам исходный промис нельзя — только
 *  перестать ждать (см. также AbortController у fetch). */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => {
        window.clearTimeout(t);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Расстояние Левенштейна (нечёткий матч команд): «откры блокнот» ≈ «блокнот». */
export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
