@echo off
REM Needs the Express share. Read-only: export CONSI special-price items; set codes are exploded with the Express recipes (STBOM).
chcp 65001 >nul
cd /d "%~dp0server"
echo Exporting special-price items...
node scripts\consi-special-price.js 2026-01-01 2026-11-30 consi-special-2569-01-11-v5.xlsx
pause
