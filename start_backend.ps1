param(
    [Parameter(Mandatory = $true, HelpMessage = "Login for the Webhooker UI")]
    [string]$Login,

    [Parameter(Mandatory = $true, HelpMessage = "Password for the Webhooker UI")]
    [string]$Password,

    [string]$ListenHost = "127.0.0.1",
    [int]$Port = 8000,
    [string]$LogFile = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$Python = if (Test-Path $VenvPython) { $VenvPython } else { "python" }

$Arguments = @(
    (Join-Path $Root "backend\app.py"),
    "--login", $Login,
    "--password", $Password,
    "--host", $ListenHost,
    "--port", "$Port"
)

if ($LogFile) {
    $Arguments += @("--log-file", $LogFile)
}

Write-Host "Starting Webhooker backend on http://${ListenHost}:${Port}" -ForegroundColor Cyan
& $Python @Arguments
exit $LASTEXITCODE
