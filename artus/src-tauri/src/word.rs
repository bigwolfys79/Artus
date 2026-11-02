//! Работа с Microsoft Word через COM-автоматизацию (PowerShell) — зеркало
//! excel.rs: книга уже открыта — пишем в неё; файл не открыт — открываем
//! невидимо, изменяем, сохраняем. Файл не указан — активный документ.
//!
//! Возможности: создать документ, дописать/напечатать текст (абзацы по \n),
//! прочитать текст, сохранить / сохранить как, статистика (слова, страницы).
//! Word принимает \r (Chr 13) как конец абзаца — \n конвертируем на месте.

use crate::util::ps;
use crate::{tr, trf};
use std::path::PathBuf;

/// Кандидаты пути: абсолютный, Рабочий стол, Документы, Загрузки.
fn resolve_file(file: &str) -> PathBuf {
    let raw = PathBuf::from(file);
    if raw.is_absolute() {
        return raw;
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        for sub in ["Documents", "Desktop", "Downloads"] {
            let p = PathBuf::from(&profile).join(sub).join(file);
            if p.exists() {
                return p;
            }
        }
        let p = PathBuf::from(&profile).join(file);
        if p.exists() {
            return p;
        }
    }
    PathBuf::from(std::env::var("APPDATA").unwrap_or_default())
        .join("com.bigwo.artus")
        .join(file)
}

/// Общий пролог: присоединиться к Word, найти/открыть документ ($doc).
/// Свой скрытый экземпляр ($created=$true) вызывающий обязан закрыть в finally.
fn prologue(file: Option<&str>) -> String {
    let head = String::from(
        "$ErrorActionPreference='Stop'\n\
         $word=$null\n\
         $created=$false\n\
         try { $word=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application') } catch {}\n",
    );
    match file {
        Some(f) => {
            let full = resolve_file(f).to_string_lossy().replace('\'', "''");
            let not_found = tr!(
                "Файл не найден: ищу в Документах, на Рабочем столе и в Загрузках — укажите имя с расширением (.docx)",
                "File not found: I look in Documents, Desktop and Downloads — give the name with the extension (.docx)"
            ).replace('\'', "''");
            let readonly = tr!(
                "Файл только для чтения — возможно, открыт в другом экземпляре Word. Закройте Word полностью и повторите.",
                "The file is read-only — it may be open in another Word instance. Close Word completely and try again."
            ).replace('\'', "''");
            format!(
                "{head}\
                 $full='{full}'\n\
                 if (-not (Test-Path -LiteralPath $full)) {{ throw '{not_found}' }}\n\
                 $doc=$null\n\
                 if ($word) {{ foreach ($d in @($word.Documents)) {{ if ($d.FullName -ieq $full) {{ $doc=$d; break }} }} }}\n\
                 if (-not $doc) {{\n\
                   if (-not $word) {{ $word=New-Object -ComObject Word.Application; $word.Visible=$false; $word.DisplayAlerts=0; $created=$true }}\n\
                   $doc=$word.Documents.Open($full)\n\
                 }}\n\
                 if ($doc.ReadOnly) {{ throw '{readonly}' }}\n",
                head = head,
                full = full,
                not_found = not_found,
                readonly = readonly,
            )
        }
        None => {
            let no_word = tr!(
                "Word не запущен: откройте документ или попросите создать новый",
                "Word is not running: open a document or ask me to create a new one"
            ).replace('\'', "''");
            let no_doc = tr!("Нет открытого документа", "No document is open").replace('\'', "''");
            format!(
                "{head}\
                 if (-not $word) {{ throw '{no_word}' }}\n\
                 $doc=$word.ActiveDocument\n\
                 if (-not $doc) {{ throw '{no_doc}' }}\n",
                head = head,
                no_word = no_word,
                no_doc = no_doc,
            )
        }
    }
}

fn epilogue() -> &'static str {
    "finally { if ($created) { $word.Quit() } }\n"
}

/// Свободный путь в Документах: DisplayAlerts=0 молча перезаписал бы
/// существующий файл — не теряем данные пользователя, добавляем (2), (3)…
fn next_free_path(doc_name: &str) -> PathBuf {
    let base = std::env::var("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Documents").join(doc_name))
        .unwrap_or_else(|_| PathBuf::from(doc_name));
    if !base.exists() {
        return base;
    }
    let stem = base.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = base
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let dir = base.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    let mut n = 2;
    loop {
        let cand = dir.join(format!("{stem} ({n}){ext}"));
        if !cand.exists() {
            return cand;
        }
        n += 1;
    }
}

/// Создать новый документ и сразу сохранить как .docx (в Документы).
#[tauri::command]
pub async fn word_create(name: Option<String>) -> Result<String, String> {
    let name = name.unwrap_or_default();
    let safe: String = name
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>()
        .trim()
        .to_string();
    let safe = if safe.is_empty() { tr!("Документ", "Document") } else { safe };
    let doc_name = if safe.to_lowercase().ends_with(".docx") {
        safe
    } else {
        format!("{safe}.docx")
    };
    tokio::task::spawn_blocking(move || {
        let path = next_free_path(&doc_name);
        let full = path.to_string_lossy().replace('\'', "''");
        let script = format!(
            "$ErrorActionPreference='Stop'\n\
             $word=New-Object -ComObject Word.Application\n\
             $word.Visible=$false\n\
             $word.DisplayAlerts=0\n\
             try {{\n\
               $doc=$word.Documents.Add()\n\
               $doc.SaveAs2('{full}', 12)\n\
               $doc.Close(0)\n\
               Write-Output 'OK'\n\
             }} finally {{ $word.Quit() }}\n"
        );
        ps(&script).map(|_| trf!("Создала документ: {}", "Created document: {}", path.to_string_lossy()))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Написать текст в документ: append=true — в конец, false — с начала
/// (существующий текст сдвигается). Абзацы разделяются переводом строки.
#[tauri::command]
pub async fn word_write(
    file: Option<String>,
    text: String,
    append: Option<bool>,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err(tr!("нечего писать: текст пустой", "nothing to write: the text is empty").into());
    }
    tokio::task::spawn_blocking(move || {
        // текст уходит через PS here-string @'...'@ — он НЕ экранирует апострофы:
        // удвоение (''→'''') попадало бы в документ как «it''s». Здесь заменять
        // нечего, только срезаем \r и защищаемся от терминатора here-string
        let text_ps = text.replace('\r', "");
        if text_ps.contains("\n'@") || text_ps.starts_with("'@") {
            // here-string сломается от строки '@ внутри текста
            return Err(tr!("текст содержит служебную последовательность — переформулируйте", "the text contains a reserved sequence — please rephrase").into());
        }
        let mut script = format!("$text=@'\n{}\n'@\n", text_ps);
        script.push_str("$text=$text -replace \"`n\", [string][char]13\n");
        script.push_str(&prologue(file.as_deref()));
        script.push_str("try {\n");
        if append.unwrap_or(true) {
            // в конец документа
            script.push_str(
                "$r=$doc.Range()\n\
                 $r.Collapse(0)\n",
            );
            // если документ не пуст и не заканчивается абзацем — начнём с нового
            script.push_str(
                "$all=$doc.Content.Text\n\
                 if ($all.Length -gt 0 -and -not $all.EndsWith([string][char]13)) { $r.InsertAfter([string][char]13) }\n",
            );
        } else {
            script.push_str("$r=$doc.Range()\n$r.Collapse(1)\n");
        }
        script.push_str("$r.InsertAfter($text)\n");
        script.push_str("if (-not $text.EndsWith([string][char]13)) { $r.InsertAfter([string][char]13) }\n");
        script.push_str("$doc.Save()\n'OK'\n} ");
        script.push_str(epilogue());
        ps(&script).map(|_| tr!("Записала в Word", "Written to Word").to_string())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Прочитать текст документа (первые `chars` символов, по умолчанию 2000).
#[tauri::command]
pub async fn word_read(file: Option<String>, chars: Option<u32>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let chars = chars.unwrap_or(2000).clamp(100, 20000) as usize;
        let script = format!(
            "{}try {{\n\
             $t=$doc.Content.Text\n\
             $t=$t -replace [string][char]13, \"`n\"\n\
             if ($t.Length -gt {chars}) {{ $t.Substring(0,{chars}) + '…' }} else {{ $t }}\n\
             }} {}",
            prologue(file.as_deref()),
            epilogue(),
        );
        ps(&script).map(|out| {
            let out = out.trim().to_string();
            if out.is_empty() {
                tr!("Документ пустой", "The document is empty").to_string()
            } else {
                out
            }
        })
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Сохранить активный/указанный документ.
#[tauri::command]
pub async fn word_save(file: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n$doc.Save()\n'OK'\n}} {}",
            prologue(file.as_deref()),
            epilogue(),
        );
        ps(&script).map(|_| tr!("Документ сохранён", "Document saved").to_string())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Сохранить активный документ под новым именем (.docx в Документы).
#[tauri::command]
pub async fn word_save_as(name: String) -> Result<String, String> {
    let safe: String = name
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>()
        .trim()
        .to_string();
    if safe.is_empty() {
        return Err(tr!("пустое имя файла", "empty file name").into());
    }
    let doc_name = if safe.to_lowercase().ends_with(".docx") {
        safe
    } else {
        format!("{safe}.docx")
    };
    tokio::task::spawn_blocking(move || {
        let path = std::env::var("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Documents").join(&doc_name))
            .unwrap_or_else(|_| PathBuf::from(&doc_name));
        let full = path.to_string_lossy().replace('\'', "''");
        let script = format!(
            "{}try {{\n\
             $doc.SaveAs2('{full}', 12)\n\
             'OK'\n\
             }} {}",
            prologue(None),
            epilogue(),
        );
        ps(&script).map(|_| trf!("Сохранила как «{}» в Документах", "Saved as “{}” in Documents", doc_name))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Статистика документа: слова, страницы, знаки.
#[tauri::command]
pub async fn word_stats(file: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n\
             'words=' + $doc.Words.Count\n\
             'pages=' + $doc.ComputeStatistics(2)\n\
             'chars=' + $doc.Characters.Count\n\
             }} {}",
            prologue(file.as_deref()),
            epilogue(),
        );
        let out = ps(&script)?;
        let get = |k: &str| {
            out.lines()
                .find(|l| l.starts_with(k))
                .and_then(|l| l.split('=').nth(1))
                .and_then(|v| v.trim().parse::<i64>().ok())
                .unwrap_or(0)
        };
        Ok(trf!(
            "Слов: {}, страниц: {}, знаков: {}",
            "Words: {}, pages: {}, characters: {}",
            get("words"),
            get("pages"),
            get("chars")
        ))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}
