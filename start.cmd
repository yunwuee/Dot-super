@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0restart.ps1"
if errorlevel 1 (
  echo Dot-super restart failed. See the message above.
  pause
  exit /b 1
)
