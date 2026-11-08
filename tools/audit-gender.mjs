// Аудит гендера реплик: сверяет русские строки в src/*.ts и src-tauri/src/*.rs
// со словарями gender.ts. Read-only. Запуск: node tools/audit-gender.mjs
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "artus");
const genderSrc = readFileSync(join(root, "src", "gender.ts"), "utf8");

function dictKeys(name) {
  const m = genderSrc.match(new RegExp(`const ${name}[^=]*= \\{([\\s\\S]*?)\\};`));
  return new Set([...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]));
}
const F2M = dictKeys("FEMALE_TO_MALE");
const IRREG = dictKeys("IRREGULAR");
const NOT_VERB = dictKeys("NOT_VERB");

function* walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(ts|rs)$/.test(f) && !/\.test\.ts$/.test(f)) yield p;
  }
}

// грубое извлечение строковых литералов (без вложенных кавычек в шаблонах — достаточно)
function strings(src) {
  const out = [];
  const re = /"([^"\\\n]{2,})"|'([^'\\\n]{2,})'|`([^`\\]{2,})`/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

const findings = [];
for (const file of [...walk(join(root, "src")), ...walk(join(root, "src-tauri", "src"))]) {
  const src = readFileSync(file, "utf8");
  for (const s of strings(src)) {
    const words = [...s.matchAll(/[а-яёА-ЯЁ]+/g)].map((x) => x[0].toLowerCase());
    for (const w of words) {
      const rel = file.replace(root + "\\", "").replace(root, "");
      // A) возвратные женские (-лась/-ился) — существительных почти не бывает
      if (/(?:лась|ился|алась|ялась|ылась|елась|ёлась)$/.test(w) && !F2M.has(w) && !/лся$/.test(w) === false) {
        findings.push([rel, "MALE-VOICE УТЕЧКА (возвратная, нет в FEMALE_TO_MALE)", w, s.slice(0, 70)]);
      }
      // A2) невозвратные женские глаголы (-ла), не покрытые словарём и не существительные
      if (/(?:ла)$/.test(w) && !/(?:лась)$/.test(w) && !F2M.has(w) && !NOT_VERB.has(w)) {
        findings.push([rel, "муж.утечка? (-ла, нет в FEMALE_TO_MALE/NOT_VERB)", w, s.slice(0, 70)]);
      }
      // B) мужские -ел/-ёл — для женского голоса правило -л→-ла даёт неверную форму
      if (/(?:ел|ёл)$/.test(w) && !IRREG.has(w) && w.length >= 4 && !NOT_VERB.has(w)) {
        findings.push([rel, "жен.голос: -ел/-ёл без irregular (правило даст «-ела»)", w, s.slice(0, 70)]);
      }
      // C) мужские краткие прилагательные/особые формы
      if (/^(готов|согласен|должен|рад|свободен|занят|уверен|внимателен|полезен|обязан|прав|время)$/.test(w) && !IRREG.has(w) && w !== "время") {
        findings.push([rel, "жен.голос: краткое прилагательное без irregular", w, s.slice(0, 70)]);
      }
    }
  }
}

const seen = new Set();
for (const [f, kind, w, ctx] of findings) {
  const key = kind + w;
  if (seen.has(key)) continue;
  seen.add(key);
  console.log(`${w.padEnd(18)} | ${kind.padEnd(46)} | ${f}`);
  console.log(`${" ".repeat(20)}| ${ctx}`);
}
console.log(`\nВсего уникальных находок: ${seen.size}`);
