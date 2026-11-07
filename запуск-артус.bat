@echo off
rem -- Запуск АРТУС (установленной версии) --
rem Ищем установленное приложение, затем локальный release-билд.

set "EXE1=%LocalAppData%\Programs\artus\artus.exe"
set "EXE2=%LocalAppData%\artus\artus.exe"
set "EXE3=%ProgramFiles%\artus\artus.exe"
set "EXE4=%~dp0artus\src-tauri\target\release\artus.exe"

if exist "%EXE1%" ( start "" "%EXE1%" & exit /b )
if exist "%EXE2%" ( start "" "%EXE2%" & exit /b )
if exist "%EXE3%" ( start "" "%EXE3%" & exit /b )
if exist "%EXE4%" ( start "" "%EXE4%" & exit /b )

echo Установленный АРТУС не найден.
echo Варианты:
rem последняя версия: номер не хардкодим, берём самый свежий *x64-setup.exe
set "NSISDIR=%~dp0artus\src-tauri\target\release\bundle\nsis"
set "SETUP="
for /f "delims=" %%f in ('dir /b /o-n /tc "%NSISDIR%\*x64-setup.exe" 2^>nul') do if not defined SETUP set "SETUP=%NSISDIR%\%%f"
if defined SETUP (
  echo   1. Установить из инсталлятора:
  echo      %SETUP%
) else (
  echo   1. Инсталлятор не собран: npm run tauri build (в папке artus^)
)
echo   2. Запустить в режиме разработки: npm run tauri dev (в папке artus)
pause
