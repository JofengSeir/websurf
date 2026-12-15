@echo off
rem Shared cargo / wasm-pack environment for every WebSurf app entrypoint.
rem Called by apps/{debug,game,viewer}/{dev,build}.cmd and src/scripts/install-wasm-bindgen.cmd.
rem Redirects caches and temp dirs into the REPOSITORY ROOT so all subprojects
rem share one copy:
rem   .cargo-home       CARGO_HOME (registry cache + prebuilt wasm-bindgen)
rem   .wasm-pack-cache  wasm-bindgen / wasm-opt cache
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

call :prepend_path "%CARGO_HOME%\bin"

for /d %%D in ("%WASM_PACK_CACHE%\.wasm-bindgen-cargo-install-*") do (
    if exist "%%D\bin\wasm-bindgen.exe" (
        set "WASM_BINDGEN=%%D\bin\wasm-bindgen.exe"
        call :prepend_path "%%D\bin"
    )
)
for /d %%D in ("%WASM_PACK_CACHE%\wasm-bindgen-*") do (
    if exist "%%D\wasm-bindgen.exe" (
        set "WASM_BINDGEN=%%D\wasm-bindgen.exe"
        call :prepend_path "%%D"
    )
    if exist "%%D\bin\wasm-bindgen.exe" (
        set "WASM_BINDGEN=%%D\bin\wasm-bindgen.exe"
        call :prepend_path "%%D\bin"
    )
)
if not defined WASM_BINDGEN if exist "%CARGO_HOME%\bin\wasm-bindgen.exe" set "WASM_BINDGEN=%CARGO_HOME%\bin\wasm-bindgen.exe"

for /d %%D in ("%WASM_PACK_CACHE%\wasm-opt-*") do (
    if exist "%%D\bin\wasm-opt.exe" (
        set "WASM_OPT=%%D\bin\wasm-opt.exe"
        call :prepend_path "%%D\bin"
    )
    if exist "%%D\wasm-opt.exe" (
        set "WASM_OPT=%%D\wasm-opt.exe"
        call :prepend_path "%%D"
    )
)
for /d %%D in ("%WASM_PACK_CACHE%\binaryen-*") do (
    if exist "%%D\bin\wasm-opt.exe" (
        set "WASM_OPT=%%D\bin\wasm-opt.exe"
        call :prepend_path "%%D\bin"
    )
)
if not defined WASM_OPT if exist "%WASM_PACK_CACHE%\bin\wasm-opt.exe" (
    set "WASM_OPT=%WASM_PACK_CACHE%\bin\wasm-opt.exe"
    call :prepend_path "%WASM_PACK_CACHE%\bin"
)
if not defined WASM_OPT if exist "%WASM_PACK_CACHE%\wasm-opt.exe" (
    set "WASM_OPT=%WASM_PACK_CACHE%\wasm-opt.exe"
    call :prepend_path "%WASM_PACK_CACHE%"
)
exit /b 0

:prepend_path
if exist "%~1" set "PATH=%~1;%PATH%"
exit /b 0
