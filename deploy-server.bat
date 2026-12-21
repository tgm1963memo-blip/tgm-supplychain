@echo off
REM Deploy server/ code to the live server through the API. See deploy-shared\deploy-server.js
cd /d "%~dp0"
node deploy-shared\deploy-server.js %*
pause
