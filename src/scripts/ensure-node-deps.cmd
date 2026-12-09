@echo off
setlocal EnableExtensions
REM Shared Node dependency bootstrap for root npm workspace.
REM Usage (from apps/<app>/dev.cmd or build.cmd):
REM   call "%~dp0..\..\src\scripts\ensure-node-deps.cmd" nopause

for %%I in ("%~dp0..\..") do set "REPO_ROOT=%%~fI"

set "PAUSE_FLAG="
if /i "%~1"=="nopause" set "PAUSE_FLAG=nopause"

if not exist "%REPO_ROOT%\package.json" (
    echo [ERROR] ensure-node-deps: repo root package.json missing: %REPO_ROOT%
    if not defined PAUSE_FLAG pause
    exit /b 1
)

echo [deps] ============================================================
echo [deps] Checking Node build dependencies (typescript / esbuild / three ...)
echo [deps] Workspace root: %REPO_ROOT%
echo [deps] ============================================================

if exist "%REPO_ROOT%\node_modules\.bin\tsc" (
    echo [deps] typescript detected at workspace root node_modules\.bin\tsc - skipping npm install.
    goto :done
)
if exist "%REPO_ROOT%\node_modules\.bin\tsc.cmd" (
    echo [deps] typescript detected at workspace root node_modules\.bin\tsc.cmd - skipping npm install.
    goto :done
)

echo [deps] Workspace dependencies not found - running npm install at repo root...
pushd "%REPO_ROOT%"
call npm install
set "INSTALL_ERR=%ERRORLEVEL%"
popd
if not "%INSTALL_ERR%"=="0" (
    echo [deps][ERROR] npm install failed. Check network connectivity and package-lock.json.
    goto :fail
)
echo [deps] npm install finished, workspace dependencies ready.

goto :done

:fail
echo.
if not defined PAUSE_FLAG pause
exit /b 1

:done
if not defined PAUSE_FLAG pause
exit /b 0
