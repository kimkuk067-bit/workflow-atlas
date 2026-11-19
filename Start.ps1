param([switch]$Check, [switch]$OpenBrowser)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$nodeExecutable = if ($nodeCommand) { $nodeCommand.Source } else { $null }
if (-not $nodeExecutable) {
    $runtimePackages = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending
    foreach ($runtimePackage in $runtimePackages) {
        $candidateNode = Join-Path $runtimePackage.InstallLocation 'dependencies\node\bin\node.exe'
        if (Test-Path -LiteralPath $candidateNode) {
            $nodeExecutable = $candidateNode
            break
        }
    }
}
if (-not $nodeExecutable) { throw 'Node.js 22+ or the Codex desktop runtime is required.' }
$codexExecutable = Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe'
if ($env:CODEX_BIN) { $codexExecutable = $env:CODEX_BIN }
if (-not (Test-Path -LiteralPath $codexExecutable)) {
    $codexCommand = Get-Command codex -ErrorAction SilentlyContinue
    if (-not $codexCommand) { throw 'Codex CLI is required. Install it from the official OpenAI source.' }
    $codexExecutable = $codexCommand.Source
}
$env:CODEX_BIN = $codexExecutable
if ($Check) {
    & $nodeExecutable --version
    & $codexExecutable --version
    exit $LASTEXITCODE
}
$roomPort = if ($env:PORT) { [int]$env:PORT } else { 8791 }
$roomUrl = 'http://127.0.0.1:' + $roomPort
$alreadyRunning = $false
try {
    $health = Invoke-RestMethod -Uri ($roomUrl + '/health') -TimeoutSec 2
    $alreadyRunning = $health.app -eq 'agent-room-codex'
} catch {}
if ($alreadyRunning) {
    if ($OpenBrowser) { Start-Process $roomUrl }
    Write-Host 'Agent Room is already running. Using the existing server.'
    exit 0
}
if ($OpenBrowser) {
    $browserScript = Join-Path $PSScriptRoot 'OpenBrowser.ps1'
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $browserScript), '-Url', $roomUrl)
}
Write-Host ('Open ' + $roomUrl + ' in your browser. Press Ctrl+C to stop.')
& $nodeExecutable (Join-Path $PSScriptRoot 'server.mjs')
exit $LASTEXITCODE
