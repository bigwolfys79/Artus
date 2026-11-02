//! Работа с Excel через COM-автоматизацию (PowerShell).
//! • Книга уже открыта в Excel — пишем/читаем прямо в ней (GetActiveObject);
//! • Файл не открыт — открываем невидимо, изменяем, сохраняем, закрываем.
//! • Файл не указан — работаем с активной книгой запущенного Excel.
//! Формулы — в английской нотации (=A1+B3, =SUM(A1:B2)): свойство Formula
//! COM принимает только латиницу; кириллические ссылки нормализует фронтенд.

use crate::util::ps;
use crate::{tr, trf};
use std::path::PathBuf;

/// Кандидаты пути: абсолютный, Рабочий стол, Документы, каталог данных.
fn resolve_file(file: &str) -> PathBuf {
    let raw = PathBuf::from(file);
    if raw.is_absolute() {
        return raw;
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        for sub in ["Desktop", "Documents", "Downloads"] {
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
    data_dir_for_test().join(file)
}

fn data_dir_for_test() -> PathBuf {
    PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("com.bigwo.artus")
}

/// Экранирование строки для вставки в одинарные кавычки PowerShell.
fn psq(s: &str) -> String {
    s.replace('\'', "''")
}

/// Общий пролог: присоединиться к Excel, найти/открыть книгу ($wb).
/// Если создали свой скрытый экземпляр ($created=$true) — вызывающий скрипт
/// обязан в finally его закрыть, иначе останутся процессы-сироты, у которых
/// потом «занят» файл («имя совпадает с другой открытой книгой»).
fn prologue(file: Option<&str>) -> String {
    let head = String::from(
        "$ErrorActionPreference='Stop'\n\
         $excel=$null\n\
         $created=$false\n\
         try { $excel=[Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application') } catch {}\n",
    );
    match file {
        Some(f) => {
            let full = resolve_file(f);
            let full = full.to_string_lossy().replace('\'', "''");
            let readonly = tr!(
                "Файл уже открыт в другом экземпляре Excel (возможно, остался скрытый). Закройте Excel полностью и повторите.",
                "The file is already open in another Excel instance (a hidden one may be left over). Close Excel completely and try again."
            ).replace('\'', "''");
            format!(
                "{head}\
                 $full='{full}'\n\
                 $wb=$null\n\
                 if ($excel) {{ foreach ($w in @($excel.Workbooks)) {{ if ($w.FullName -ieq $full) {{ $wb=$w; break }} }} }}\n\
                 if (-not $wb) {{\n\
                   if (-not $excel) {{ $excel=New-Object -ComObject Excel.Application; $excel.Visible=$false; $excel.DisplayAlerts=$false; $created=$true }}\n\
                   $wb=$excel.Workbooks.Open($full)\n\
                 }}\n\
                 if ($wb.ReadOnly) {{ throw '{readonly}' }}\n",
                head = head,
                full = full,
                readonly = readonly,
            )
        }
        None => {
            let no_excel = tr!(
                "Excel не запущен: откройте книгу в Excel или укажите файл",
                "Excel is not running: open the workbook in Excel or specify a file"
            ).replace('\'', "''");
            let no_wb = tr!("Нет открытой книги", "No workbook is open").replace('\'', "''");
            format!(
                "{head}\
                 if (-not $excel) {{ throw '{no_excel}' }}\n\
                 $wb=$excel.ActiveWorkbook\n\
                 if (-not $wb) {{ throw '{no_wb}' }}\n",
                head = head,
                no_excel = no_excel,
                no_wb = no_wb,
            )
        }
    }
}

/// Финал: закрыть свой скрытый экземпляр (книга уже сохранена).
fn epilogue() -> &'static str {
    "finally { if ($created) { $excel.Quit() } }\n"
}

/// Выбор листа (после пролога).
fn pick_sheet(sheet: &str) -> String {
    format!("$ws=$wb.Worksheets.Item('{}')\n", psq(sheet))
}

/// Записать формулу и/или значение в ячейку, сохранить книгу.
#[tauri::command]
pub async fn excel_write(
    file: Option<String>,
    sheet: String,
    cell: String,
    value: Option<String>,
    formula: Option<String>,
) -> Result<String, String> {
    if formula.is_none() && value.is_none() {
        return Err(tr!("нечего записывать: нет ни формулы, ни значения", "nothing to write: no formula and no value").into());
    }
    tokio::task::spawn_blocking(move || {
        let mut script = prologue(file.as_deref());
        script.push_str("try {\n");
        script.push_str(&pick_sheet(&sheet));
        if let Some(f) = formula.as_deref() {
            script.push_str(&format!("$ws.Range('{}').Formula='{}'\n", psq(&cell), psq(f)));
        }
        if let Some(v) = value.as_deref() {
            script.push_str(&format!("$ws.Range('{}').Value2='{}'\n", psq(&cell), psq(v)));
        }
        script.push_str("$wb.Save()\n'OK'\n} ");
        script.push_str(epilogue());
        ps(&script).map(|_| {
            trf!(
                "Записал в «{}» ячейку {}: {}",
                "Written to “{}” cell {}: {}",
                sheet,
                cell,
                formula.clone().unwrap_or_else(|| value.clone().unwrap_or_default())
            )
        })
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Прочитать ячейку (значение, а для формул — и саму формулу).
#[tauri::command]
pub async fn excel_read(
    file: Option<String>,
    sheet: String,
    cell: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let formula_label = tr!("формула", "formula");
        let empty_label = tr!("пусто", "empty").replace('\'', "''");
        let script = format!(
            "{}try {{\n{}\n\
             $v=$ws.Range('{}').Value2\n\
             $f=$ws.Range('{}').Formula\n\
             if ($f -like '=*') {{ \"=$($ws.Range('{}').Value2) ({formula_label} $f)\" }} else {{ \"$(if ($null -ne $v) {{ $v }} else {{ '{empty_label}' }})\" }}\n\
             }} {}",
            prologue(file.as_deref()),
            pick_sheet(&sheet),
            psq(&cell),
            psq(&cell),
            psq(&cell),
            epilogue(),
        );
        ps(&script).map(|out| {
            let out = out.trim().to_string();
            if out.is_empty() {
                tr!("Пусто", "Empty").to_string()
            } else {
                out
            }
        })
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Список листов книги.
#[tauri::command]
pub async fn excel_sheets(file: Option<String>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n$names=@()\n\
             foreach ($s in @($wb.Worksheets)) {{ $names += $s.Name }}\n\
             $names -join '|'\n}} {}",
            prologue(file.as_deref()),
            epilogue(),
        );
        let out = ps(&script)?;
        Ok(out.split('|').map(String::from).filter(|s| !s.is_empty()).collect())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Сохранить активную книгу (или указанный файл).
#[tauri::command]
pub async fn excel_save(file: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n$wb.Save()\n'OK'\n}} {}",
            prologue(file.as_deref()),
            epilogue(),
        );
        ps(&script).map(|_| tr!("Книга сохранена", "Workbook saved").to_string())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

// ── Расширенные возможности: диапазоны, книги, листы, строки, CSV ──────────

/// Прочитать диапазон ячеек — текст, строки через \n, колонки через \t.
#[tauri::command]
pub async fn excel_read_range(
    file: Option<String>,
    sheet: String,
    range: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let too_big = tr!(
            "слишком большой диапазон — укажите конкретный (например A1:C20)",
            "the range is too large — use a specific one (e.g. A1:C20)"
        ).replace('\'', "''");
        let script = format!(
            "{}try {{\n{}\n\
             $r=$ws.Range('{}')\n\
             $rows=$r.Rows.Count\n\
             $cols=$r.Columns.Count\n\
             if ($rows -gt 5000 -or $cols -gt 100) {{ throw '{too_big}' }}\n\
             $lines=@()\n\
             for ($i=1; $i -le $rows; $i++) {{\n\
               $line=@()\n\
               for ($j=1; $j -le $cols; $j++) {{\n\
                 $v=$r.Cells.Item($i,$j).Value2\n\
                 $line += \"$(if ($null -ne $v) {{ $v }} else {{ '' }})\"\n\
               }}\n\
               $lines += ($line -join [char]9)\n\
             }}\n\
             $lines -join [char]10\n\
             }} {}",
            prologue(file.as_deref()),
            pick_sheet(&sheet),
            psq(&range),
            epilogue(),
            too_big = too_big,
        );
        let out = ps(&script)?;
        Ok(if out.is_empty() { tr!("Диапазон пустой", "The range is empty").into() } else { out })
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Записать значения в диапазон: `values` — строки таблицы, разделитель
/// строк \n, колонок — \t. Запись от левого верхнего угла `range`.
#[tauri::command]
pub async fn excel_write_range(
    file: Option<String>,
    sheet: String,
    range: String,
    values: String,
) -> Result<String, String> {
    if values.trim().is_empty() {
        return Err(tr!("нечего записывать: значения пустые", "nothing to write: the values are empty").into());
    }
    if values.contains("\n'@") || values.starts_with("'@") {
        return Err(tr!("значения содержат служебную последовательность — переформулируйте", "the values contain a reserved sequence — please rephrase").into());
    }
    tokio::task::spawn_blocking(move || {
        // значения передаём here-string'ом: табы и переводы строк сохраняются
        let mut script = format!("$raw=@'\n{}\n'@\n", values.replace('\r', ""));
        script.push_str(&prologue(file.as_deref()));
        script.push_str("try {\n");
        script.push_str(&pick_sheet(&sheet));
        script.push_str(
            "$lines=$raw -split \"`n\" | Where-Object { $_ -ne '' }\n\
             $rows=$lines.Count\n\
             $cols=($lines[0] -split [char]9).Count\n\
             $arr=New-Object 'object[,]' $rows,$cols\n\
             for ($i=0; $i -lt $rows; $i++) {\n\
               $cells=($lines[$i] -split [char]9)\n\
               for ($j=0; $j -lt $cols; $j++) {\n\
                 $arr[$i,$j]=$(if ($j -lt $cells.Count) { $cells[$j] } else { '' })\n\
               }\n\
             }\n",
        );
        script.push_str(&format!(
            "$ws.Range('{}').Resize($rows,$cols).Value2=$arr\n",
            psq(&range)
        ));
        script.push_str("$wb.Save()\n'OK'\n} ");
        script.push_str(epilogue());
        ps(&script).map(|_| trf!("Записала диапазон {}", "Written to range {}", range.to_uppercase()))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Создать новую книгу .xlsx (на Рабочем столе) и открыть её в Excel.
#[tauri::command]
pub async fn excel_create(name: Option<String>) -> Result<String, String> {
    let name = name.unwrap_or_default();
    let safe: String = name
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>()
        .trim()
        .to_string();
    let safe = if safe.is_empty() { tr!("Книга", "Book") } else { safe };
    let book = if safe.to_lowercase().ends_with(".xlsx") {
        safe
    } else {
        format!("{safe}.xlsx")
    };
    tokio::task::spawn_blocking(move || {
        let base = std::env::var("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Desktop").join(&book))
            .unwrap_or_else(|_| PathBuf::from(&book));
        // DisplayAlerts=$false молча перезаписал бы существующую книгу —
        // не теряем данные пользователя: добавляем (2), (3)…
        let mut path = base.clone();
        if base.exists() {
            let stem = base.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let ext = base.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
            let dir = base.parent().map(|d| d.to_path_buf()).unwrap_or_default();
            let mut n = 2;
            loop {
                let cand = dir.join(format!("{stem} ({n}){ext}"));
                if !cand.exists() {
                    path = cand;
                    break;
                }
                n += 1;
            }
        }
        let full = path.to_string_lossy().replace('\'', "''");
        // 51 = xlOpenXMLWorkbook (.xlsx). Экземпляр оставляем видимым: книгу
        // пользователь сразу видит, скрытых процессов-сирот не остаётся.
        let script = format!(
            "$ErrorActionPreference='Stop'\n\
             $excel=$null\n\
             try {{ $excel=[Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application') }} catch {{}}\n\
             if (-not $excel) {{ $excel=New-Object -ComObject Excel.Application; $excel.Visible=$true }}\n\
             $excel.DisplayAlerts=$false\n\
             $wb=$excel.Workbooks.Add()\n\
             $wb.SaveAs('{full}', 51)\n\
             Write-Output 'OK'\n"
        );
        ps(&script).map(|_| trf!("Создала книгу: {}", "Created workbook: {}", path.to_string_lossy()))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Добавить лист в книгу.
#[tauri::command]
pub async fn excel_add_sheet(file: Option<String>, name: String) -> Result<String, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(tr!("пустое имя листа", "empty sheet name").into());
    }
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n\
             $new=$wb.Worksheets.Add()\n\
             $new.Name='{}'\n\
             $wb.Save()\n\
             'OK'\n\
             }} {}",
            prologue(file.as_deref()),
            psq(&name),
            epilogue(),
        );
        ps(&script).map(|_| trf!("Лист «{name}» добавил и сохранил книгу", "Sheet “{name}” added and the workbook saved"))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Переименовать лист.
#[tauri::command]
pub async fn excel_rename_sheet(
    file: Option<String>,
    old: String,
    new: String,
) -> Result<String, String> {
    let (old, new) = (old.trim().to_string(), new.trim().to_string());
    if old.is_empty() || new.is_empty() {
        return Err(tr!("нужны оба имени: старое и новое", "both names are needed: the old one and the new one").into());
    }
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "{}try {{\n\
             $wb.Worksheets.Item('{}').Name='{}'\n\
             $wb.Save()\n\
             'OK'\n\
             }} {}",
            prologue(file.as_deref()),
            psq(&old),
            psq(&new),
            epilogue(),
        );
        ps(&script).map(|_| trf!("Лист «{old}» → «{new}»", "Sheet “{old}” → “{new}”"))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Дописать строку в конец данных листа. `values` — ячейки строки по порядку.
#[tauri::command]
pub async fn excel_append_row(
    file: Option<String>,
    sheet: String,
    values: Vec<String>,
) -> Result<String, String> {
    if values.is_empty() || values.iter().all(|v| v.trim().is_empty()) {
        return Err(tr!("нечего дописывать: строка пустая", "nothing to append: the row is empty").into());
    }
    tokio::task::spawn_blocking(move || {
        // значения — экранированными литералами (их немного, массив короткий)
        let items: Vec<String> = values
            .iter()
            .map(|v| format!("'{}'", v.replace('\'', "''")))
            .collect();
        let script = format!(
            "{}try {{\n{}\n\
             $ur=$ws.UsedRange\n\
             $last=$ur.Row + $ur.Rows.Count - 1\n\
             if ($last -eq 1 -and $null -eq $ws.Cells.Item(1,1).Value2) {{ $row=1 }} else {{ $row=$last+1 }}\n\
             $vals=@({})\n\
             for ($j=0; $j -lt $vals.Count; $j++) {{ $ws.Cells.Item($row,($j+1))=$vals[$j] }}\n\
             $wb.Save()\n\
             \"row=$row\"\n\
             }} {}",
            prologue(file.as_deref()),
            pick_sheet(&sheet),
            items.join(","),
            epilogue(),
        );
        let out = ps(&script)?;
        let row = out
            .lines()
            .find(|l| l.starts_with("row="))
            .and_then(|l| l[4..].trim().parse::<i64>().ok())
            .unwrap_or(0);
        Ok(trf!(
            "Дописала строку №{row} на лист «{sheet}»: {}",
            "Appended row #{row} to sheet “{sheet}”: {}",
            values.join(" | ")
        ))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Выгрузить лист в CSV (UTF-8 с BOM, чтобы Excel открыл кириллицу).
#[tauri::command]
pub async fn excel_export_csv(
    file: Option<String>,
    sheet: String,
    name: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let book_name = file.clone().unwrap_or_else(|| tr!("Книга", "Book"));
        let too_big_sheet = tr!("слишком большой лист", "the sheet is too large").replace('\'', "''");
        let stem = name
            .map(|n| {
                let s: String = n
                    .chars()
                    .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
                    .collect();
                s.trim().trim_end_matches(".csv").trim().to_string()
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                PathBuf::from(&book_name)
                    .file_stem()
                    .map(|s| format!("{}_{}", s.to_string_lossy(), sheet))
                    .unwrap_or_else(|| sheet.clone())
            });
        let path = std::env::var("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Desktop").join(format!("{stem}.csv")))
            .unwrap_or_else(|_| PathBuf::from(format!("{stem}.csv")));
        let full = path.to_string_lossy().replace('\'', "''");
        let script = format!(
            "{}try {{\n{}\n\
             $r=$ws.UsedRange\n\
             $rows=$r.Rows.Count\n\
             $cols=$r.Columns.Count\n\
             if ($rows -gt 100000) {{ throw '{too_big_sheet}' }}\n\
             $sb=New-Object System.Text.StringBuilder\n\
             for ($i=1; $i -le $rows; $i++) {{\n\
               $line=@()\n\
               for ($j=1; $j -le $cols; $j++) {{\n\
                 $v=$r.Cells.Item($i,$j).Text\n\
                 $v=\"$v\"\n\
                 if ($v -match '[,;\"]') {{ $v='\"' + $v.Replace('\"','\"\"') + '\"' }}\n\
                 $line += $v\n\
               }}\n\
               [void]$sb.AppendLine(($line -join ';'))\n\
             }}\n\
             [System.IO.File]::WriteAllText('{full}', $sb.ToString(), (New-Object System.Text.UTF8Encoding $true))\n\
             'OK'\n\
             }} {}",
            prologue(file.as_deref()),
            pick_sheet(&sheet),
            epilogue(),
            too_big_sheet = too_big_sheet,
        );
        ps(&script).map(|_| trf!("Сохранила CSV: {}", "Saved CSV: {}", path.to_string_lossy()))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}
