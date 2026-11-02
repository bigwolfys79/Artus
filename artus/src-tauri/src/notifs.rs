//! Этап 16: чтение уведомлений Windows через UserNotificationListener
//! (WinRT из PowerShell 5.1, полностью локально). Доступ управляет сама
//! Windows: если статус не Allowed — честная ошибка с инструкцией.

use serde::Serialize;

use crate::{tr, trf};

/// Одно уведомление (этап 16).
#[derive(Serialize)]
pub struct NotifItem {
    pub id: u64,
    pub app: String,
    pub time: String,
    pub title: String,
    pub body: String,
}

/// Статический скрипт: без format! — нечего экранировать.
/// Подводные камни WinRT-проекций (проверено вживую):
///  • enum доступа называется UserNotificationListenerAccessStatus;
///  • бэктик в IAsyncOperation`1 маскируется кавычками → собираем [char]96;
///  • GetBinding принимает СТРОКУ "ToastGeneric" (проекция enum→string).
const PS_NOTIFS: &str = r#"
$ErrorActionPreference='Stop'
$null=[Windows.UI.Notifications.Management.UserNotificationListener,Windows.UI.Notifications,ContentType=WindowsRuntime]
$null=[Windows.UI.Notifications.NotificationKinds,Windows.UI,ContentType=WindowsRuntime]
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$at=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
function Await($op,$t) { $m=$at.MakeGenericMethod($t); $tk=$m.Invoke($null,@($op)); $tk.Wait(-1) | Out-Null; $tk.Result }
$listener=[Windows.UI.Notifications.Management.UserNotificationListener]::Current
$st=[Windows.UI.Notifications.Management.UserNotificationListener].GetMethod('RequestAccessAsync').ReturnType.GetGenericArguments()[0]
$access=Await ($listener.RequestAccessAsync()) $st
if ("$access" -ne 'Allowed') { Write-Output ('STATUS:' + $access); exit 0 }
$lt=[Windows.UI.Notifications.Management.UserNotificationListener].GetMethod('GetNotificationsAsync').ReturnType.GetGenericArguments()[0]
$nots=Await ($listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) $lt
$items=@()
foreach ($n in ($nots | Sort-Object -Property { $_.CreationTime } -Descending)) {
  $app=$n.AppInfo.DisplayInfo.DisplayName
  $time=$n.CreationTime.ToLocalTime().ToString('yyyy-MM-dd HH:mm')
  $t=''; $b=''
  $binding=$n.Notification.Visual.GetBinding('ToastGeneric')
  if ($binding) {
    $els=@($binding.GetTextElements())
    if ($els.Count -gt 0) { $t=$els[0].Text }
    if ($els.Count -gt 1) { $b=(@($els | Select-Object -Skip 1) | ForEach-Object { $_.Text }) -join ' ' }
  }
  $items += [pscustomobject]@{ id=[uint64]$n.Id; app=$app; time=$time; title=$t; body=$b }
}
$items | Select-Object -First 25 | ConvertTo-Json -Compress
"#;

fn human_status(status: &str) -> String {
    match status {
        "DeniedByUser" | "DeniedBySystem" => {
            tr!("Доступ к уведомлениям запрещён. Разрешите его: Параметры Windows → Система → Уведомления → доступ приложений к уведомлениям.",
                "Notification access is denied. Allow it in: Windows Settings → System → Notifications → app access to notifications.")
        }
        "Unavailable" => {
            tr!("Служба уведомлений Windows недоступна.", "The Windows notification service is unavailable.")
        }
        other => trf!("Windows не дала доступ к уведомлениям (статус {other}).", "Windows did not grant notification access (status {other})."),
    }
}

#[tauri::command(async)]
pub fn notifications_list() -> Result<Vec<NotifItem>, String> {
    let raw = crate::util::ps(PS_NOTIFS)?;
    if let Some(status) = raw.strip_prefix("STATUS:") {
        return Err(human_status(status.trim()));
    }
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| trf!("ошибка разбора уведомлений: {e}", "notification parse error: {e}"))?;
    let arr = match v {
        serde_json::Value::Array(a) => a,
        obj => vec![obj],
    };
    let mut out = Vec::new();
    for item in arr {
        let id = item.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
        let s = |k: &str| {
            item.get(k)
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string()
        };
        out.push(NotifItem {
            id,
            app: s("app"),
            time: s("time"),
            title: s("title"),
            body: s("body"),
        });
    }
    Ok(out)
}
