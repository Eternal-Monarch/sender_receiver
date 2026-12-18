@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js LTS from https://nodejs.org
  pause
  exit /b 1
)
start "" /min cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:4000"
node server.js
pause
