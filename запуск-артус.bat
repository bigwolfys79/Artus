@echo off
rem ── Запуск АРТУС (установленной версии) ──
rem Ищем установленное приложение, затем локальный release-билд.

set "EXE1=%LocalAppData%\Programs\artus\artus.exe"
set "EXE2=%LocalAppData%\artus\artus.exe"
set "EXE3=C:\Program Files\artus\artus.exe"
set "EXE4=%~dp0artus\src-tauri\target\release\artus.exe"

if exist "%EXE1%" ( start "" "%EXE1%" & exit /b )
if exist "%EXE2%" ( start "" "%EXE2%" & exit /b )
if exist "%EXE3%" ( start "" "%EXE3%" & exit /b )
if exist "%EXE4%" ( start "" "%EXE4%" & exit /b )

echo Установленный АРТУС не найден.
echo Варианты:
echo   1. Установить из инсталлятора:
echo      %~dp0artus\src-tauri\target\release\bundle\nsis\artus_0.1.0_x64-setup.exe
echo   2. Запустить в режиме разработки: npm run tauri dev (в папке artus)
pause
