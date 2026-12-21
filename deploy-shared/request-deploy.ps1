# Run ON ANY MACHINE that syncs this folder via OneDrive, when frontend changes (index.html) are ready
# to go live. Drops .deploy-request next to this script; deploy-shared/tunnel-watch.js on the server
# (Task Scheduler, every minute, holds the only Vercel login) waits until the synced files have been
# quiet for 45 s, builds + deploys both web apps, and writes .deploy-status.txt, which syncs back here.
# Backend changes (server/...) still need restart-server.bat FIRST - the old server drops new fields.
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$requestFile = Join-Path $dir '.deploy-request'
$statusFile = Join-Path $dir '.deploy-status.txt'
$timeoutMinutes = 15

$before = if (Test-Path $statusFile) { (Get-Item $statusFile).LastWriteTimeUtc } else { [datetime]::MinValue }
Set-Content -Path $requestFile -Value "$(Get-Date -Format o) $env:COMPUTERNAME"
Write-Host 'Deploy requested. Waiting for OneDrive sync + build + Vercel deploy (usually 3-6 minutes)...'

$deadline = (Get-Date).AddMinutes($timeoutMinutes)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 10
  if ((Test-Path $statusFile) -and (Get-Item $statusFile).LastWriteTimeUtc -gt $before) {
    $status = Get-Content $statusFile -Encoding UTF8
    $color = if ($status[0] -match ' OK ') { 'Green' } else { 'Red' }
    Write-Host ''
    Write-Host $status[0] -ForegroundColor $color
    $status | Select-Object -Skip 1 | ForEach-Object { Write-Host "  $_" }
    return
  }
}
Write-Host "No answer from the server after $timeoutMinutes minutes." -ForegroundColor Yellow
Write-Host 'Check: OneDrive is syncing on both machines, the tunnel-watch task is running on the server,'
Write-Host 'and deploy-shared\tunnel-watch.log on the server. The request stays queued until the server picks it up.'
