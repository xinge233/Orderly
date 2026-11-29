@echo off
rem Run from the directory containing this launcher. start.ps1 discovers JDK 21.
rem Arguments are forwarded unchanged. The default mode depends on the package contents.
rem Preserve the launch exit code and pause on errors when opened by double-clicking.

setlocal
cd /d "%~dp0"

rem Restore built-in Windows PowerShell modules if launched from PowerShell 7.
set "WINDOWS_POWERSHELL_MODULES=%ProgramFiles%\WindowsPowerShell\Modules;%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
if defined PSModulePath (
  set "PSModulePath=%WINDOWS_POWERSHELL_MODULES%;%PSModulePath%"
) else (
  set "PSModulePath=%WINDOWS_POWERSHELL_MODULES%"
)

if not "%~1"=="" goto forward_args
if exist "%~dp0runtime-manifest.json" goto start_runtime
if not exist "%~dp0maven-repository" goto start_online

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -MavenOffline -BackgroundModules
goto capture_exit

:forward_args
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
goto capture_exit

:start_online
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -BackgroundModules
goto capture_exit

:start_runtime
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -RuntimeManifest "%~dp0runtime-manifest.json"

:capture_exit
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" pause
exit /b %EXIT_CODE%
