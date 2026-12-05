
$ErrorActionPreference = 'Stop'
$uninstall = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall'
if (!(Test-Path -LiteralPath $uninstall)) { New-Item -Path $uninstall -Force | Out-Null }
Set-Location ts/packages/browser
$red = 0
foreach($attempt in 1..8) {
    $log = Join-Path $env:PE_OFFLOAD_DIR "a10-attempt-$attempt.log"
    pnpm exec vp test run tests/acceptance.test.ts -t 'A10 keeper death sweeps Windows registrations and retained app recovers' *> $log
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        $red++
        Get-Content -LiteralPath $log -Tail 32
    }
    Write-Output "A10 attempt $attempt exit $code"
}
[pscustomobject]@{attempts=8;failures=$red;source=(git rev-parse 'HEAD^').Trim()} | ConvertTo-Json | Set-Content (Join-Path $env:PE_OFFLOAD_DIR 'a10-result.json')
if ($red) { exit 1 }
