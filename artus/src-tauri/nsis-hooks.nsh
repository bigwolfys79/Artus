; Хуки NSIS-установщика АРТУСА: перед копированием файлов гасим запущенные
; процессы приложения — иначе старый artus.exe держит файлы (и llama-server.exe
; держит DLL движка), и установка падает «Невозможно открыть файл для записи».
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec 'taskkill /F /IM artus.exe'
  nsExec::Exec 'taskkill /F /IM llama-server.exe'
  Sleep 800
!macroend
