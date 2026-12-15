@echo off
rem Shared cargo / wasm-pack environment for every WebSurf app entrypoint.
rem Called by apps/{debug,game,viewer}/{dev,build}.cmd and src/scripts/install-wasm-bindgen.cmd.
rem Redirects caches and temp dirs into the REPOSITORY ROOT so all subprojects
rem share one copy:
rem   .cargo-home       CARGO_HOME (registry cache + prebuilt wasm-bindgen)
rem   .wasm-pack-cache  wasm-bindgen download / cargo-install cache
rem   .tmp              TMP/TEMP for build tooling
rem Usage (from any app root script):
rem   call "%~dp0..\..\src\scripts\cargo-env.cmd"
rem NOTE: keep this file pure ASCII with CRLF line endings.

for %%I in ("%~dp0..\..") do set "WSF_REPO_ROOT=%%~fI"
set "CARGO_HOME=%WSF_REPO_ROOT%\.cargo-home"
set "WASM_PACK_CACHE=%WSF_REPO_ROOT%\.wasm-pack-cache"
set "TMP=%WSF_REPO_ROOT%\.tmp"
set "TEMP=%WSF_REPO_ROOT%\.tmp"

if not exist "%CARGO_HOME%" mkdir "%CARGO_HOME%"
if not exist "%WASM_PACK_CACHE%" mkdir "%WASM_PACK_CACHE%"
if not exist "%TMP%" mkdir "%TMP%"

if exist "%CARGO_HOME%\bin" set "PATH=%CARGO_HOME%\bin;%PATH%"

for /d %%D in ("%WASM_PACK_CACHE%\.wasm-bindgen-cargo-install-*") do (
    if exist "%%D\bin\wasm-bindgen.exe" (
        set "WASM_BINDGEN=%%D\bin\wasm-bindgen.exe"
        set "PATH=%%D\bin;%PATH%"
    )
)
if not defined WASM_BINDGEN if exist "%CARGO_HOME%\bin\wasm-bindgen.exe" set "WASM_BINDGEN=%CARGO_HOME%\bin\wasm-bindgen.exe"

for /d %%D in ("%WASM_PACK_CACHE%\binaryen-*") do (
    if exist "%%D\bin\wasm-opt.exe" (
        set "WASM_OPT=%%D\bin\wasm-opt.exe"
        set "PATH=%%D\bin;%PATH%"
    )
)
if not defined WASM_OPT if exist "%WASM_PACK_CACHE%\bin\wasm-opt.exe" (
    set "WASM_OPT=%WASM_PACK_CACHE%\bin\wasm-opt.exe"
    set "PATH=%WASM_PACK_CACHE%\bin;%PATH%"
)
if not defined WASM_OPT if exist "%WASM_PACK_CACHE%\wasm-opt.exe" (
    set "WASM_OPT=%WASM_PACK_CACHE%\wasm-opt.exe"
    set "PATH=%WASM_PACK_CACHE%;%PATH%"
)
exit /b 0
