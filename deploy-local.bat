@echo off
rem Deploy the web apps to Vercel straight from THIS machine (no waiting for the server).
rem One-time setup per machine:
rem   1) npm i -g vercel
rem   2) create a token at vercel.com/account/tokens (set an expiry), then in PowerShell:
rem      $t = Read-Host 'Vercel token'; [Environment]::SetEnvironmentVariable('VERCEL_TOKEN', $t, 'User')
rem      and open a new window. Never save the token inside this OneDrive folder.
rem If server/ code changed too, run restart-server.bat first.
rem No token / CLI on this machine? Use deploy-web.bat instead (the server deploys for you).
chcp 65001 >nul
node "%~dp0deploy-shared\deploy-local.js" %*
pause
