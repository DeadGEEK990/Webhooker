param(
    [string]$ListenHost = "127.0.0.1",
    [int]$Port = 5500
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$Python = if (Test-Path $VenvPython) { $VenvPython } else { "python" }

Write-Host "Starting Webhooker frontend on http://${ListenHost}:${Port}/login.html" -ForegroundColor Cyan
& $Python (Join-Path $Root "frontend\serve.py") --host $ListenHost --port "$Port"
exit $LASTEXITCODE
