@echo off
rem claude-board server watchdog: restarts server.ts 5 sec after it stops (started by task "session-board").
rem To stop: stop the task, then stop the "bun server.ts" process (see README).
rem Keep this file ASCII only (cmd reads it in the system code page).
cd /d "%~dp0"
if not exist data mkdir data
:loop
"%USERPROFILE%\.bun\bin\bun.exe" server.ts >>data\server-console.log 2>&1
echo %date% %time% [loop] server.ts stopped (exit code %errorlevel%), restarting in 5 sec>>data\server.log
rem "timeout" does not work without a console input, so wait with ping
ping -n 6 127.0.0.1 >nul
goto loop
