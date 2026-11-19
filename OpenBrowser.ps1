param([Parameter(Mandatory=$true)][string]$Url)
$ErrorActionPreference = 'Stop'
if ($Url -notmatch '^http://127\.0\.0\.1:[0-9]{1,5}$') { throw 'Local Agent Room URL required.' }
for ($attempt=0; $attempt -lt 60; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri ($Url + '/health') -TimeoutSec 1
        if ($health.app -eq 'agent-room-codex') {
            Start-Process $Url
            exit 0
        }
    } catch {}
    Start-Sleep -Milliseconds 500
}
