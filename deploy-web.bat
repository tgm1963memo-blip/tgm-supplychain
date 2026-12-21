@echo off
rem Double-click on any machine: asks the server to build + deploy the web apps (tss-supplychain / tss-planning) to Vercel.
rem If server/ code changed too, run restart-server.bat first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy-shared\request-deploy.ps1"
pause
