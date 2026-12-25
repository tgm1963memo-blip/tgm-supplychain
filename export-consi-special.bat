@echo off
REM Run ON THE SERVER (needs the Express share). Read-only: find where set recipes are stored, then export CONSI special-price items.
chcp 65001 >nul
cd /d "%~dp0server"
echo [1/2] Searching Express tables for set recipes...
node scripts\find-set-recipe.js find-set-recipe.txt
echo.
echo [2/2] Exporting special-price items...
node scripts\consi-special-price.js 2026-01-01 2026-11-30 consi-special-2569-01-11-v4.xlsx
pause
