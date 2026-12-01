@echo off
rem Desktop launcher: starts the Lead Engine GUI and opens it in the browser. Closing this window stops it.
cd /d "%~dp0"
title Lead Engine
rem Same version on every device: get the latest code from GitHub (skipped quietly when offline).
for /f %%h in ('git rev-parse HEAD') do set BEFORE=%%h
git pull --ff-only --quiet
for /f %%h in ('git rev-parse HEAD') do set AFTER=%%h
if not exist node_modules set AFTER=install
if not "%BEFORE%"=="%AFTER%" call npm install --no-audit --no-fund
rem Same settings and leads on every device: the private LeadGen-data repo (.env on main; leads sync from inside the app).
if not exist data\shared\.git git clone -q https://github.com/despairr1/LeadGen-data.git data\shared
git -C data\shared pull -q --ff-only
call npx tsx src/gui/server.ts --open
if errorlevel 1 pause
