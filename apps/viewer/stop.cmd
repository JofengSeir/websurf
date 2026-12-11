@echo off
chcp 65001 >nul
setlocal EnableExtensions
title WebSurf-viewer - Stop dev/start servers

REM Stops this app's dev (8100) and start (8101) servers.
REM Delegates to dev-port.mjs: it only kills WebSurf own server on that port
REM (node serve.mjs with a matching PID file, or legacy python serve.py) and
REM never touches a foreign process. Optional arg: stop a single port.
REM dev/start servers run in their own launcher console; Ctrl+C there stops them,
REM and the menu lets you restart in place. This script is the from-anywhere kill switch.

set "PORTS=8100 8101"
if not "%~1"=="" set "PORTS=%~1"

for %%P in (%PORTS%) do call node "%~dp0..\..\src\scripts\dev-port.mjs" %%P
pause
exit /b 0
