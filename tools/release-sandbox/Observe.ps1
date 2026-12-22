param([Parameter(Mandatory)][string]$InstallRoot, [Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Observer runs only in Windows Sandbox.' }
$manifestPath = Join-Path $InstallRoot 'product.payloads.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$hostPayload = @($manifest.payloads | Where-Object name -eq 'host')
if ($hostPayload.Count -ne 1) { throw 'One host payload required.' }
$claim = Get-Content -LiteralPath (Join-Path $InstallRoot 'state\service\host.json') -Raw | ConvertFrom-Json
$exe = Join-Path $InstallRoot ('bin\host\' + $hostPayload[0].entry)
$process = Get-Process -Id $claim.pid -ErrorAction Stop
$runtime = @($manifest.payloads | Where-Object {$_.name -eq 'runtime' -and $_.type -eq 'VersionedApp'})
$drift = [math]::Abs(($process.StartTime.ToUniversalTime() - [datetime]::Parse($claim.processStartUtc).ToUniversalTime()).TotalMilliseconds)
if ($claim.lane -ne 'installed' -or $claim.executablePath -ne $exe -or $process.Path -ne $exe -or $drift -gt 2000 -or $claim.version -ne $manifest.version) { throw 'Service claim and executable identity disagree.' }
$uri = 'http://127.0.0.1:' + $claim.port + $hostPayload[0].service.health
if (!$claim.token) { throw 'Installed host service token missing.' }
$health = Invoke-RestMethod $uri -Headers @{'X-Pe-Service-Token'=$claim.token} -TimeoutSec 5
if ($health.processId -ne $process.Id) { throw 'Responsive host identity disagrees with service claim.' }
$trayPath = Join-Path (Split-Path $exe) 'tray\Pe.Host.Tray.exe'
# The launcher owns the service. In builds with a separate runtime its Node child starts Tray.
$trayParent = $process.Id
if ($runtime.Count) {
    if ($runtime.Count -ne 1) { throw 'Expected one runtime payload.' }
    $node = Join-Path $InstallRoot ('bin\runtime\' + $runtime[0].entry.Replace('/','\'))
    $workers = @([PeConsoleObserver]::ReadProcesses() | Where-Object { $_.ParentPid -eq $process.Id -and $_.Executable -eq $node })
    if ($workers.Count -ne 1) { throw 'Expected one installed server child of the launcher.' }
    $trayParent = $workers[0].Pid
}
$trays = @(Get-Process Pe.Host.Tray -ErrorAction SilentlyContinue | ForEach-Object { [PeConsoleObserver]::ProcessAt([uint32]$_.Id) } | Where-Object { $_.Executable -eq $trayPath })
if ($trays.Count -ne 1 -or $trays[0].ParentPid -ne $trayParent) { throw 'Exactly one installed tray child required.' }
# Process and window census are observations. Tray icon and interactive window behavior require UI evidence.
$windows = @(Get-Process | Where-Object MainWindowHandle -ne 0 | Select-Object Id, ProcessName, MainWindowTitle)
@{ observedAtUtc = [datetime]::UtcNow.ToString('o'); version = $manifest.version; instanceId = $claim.instanceId; pid = $process.Id; processStartUtc = $process.StartTime.ToUniversalTime().ToString('o'); executable = $process.Path; executableHash = (Get-FileHash $exe).Hash; health = $health; tray = $trays; windows = $windows; uiBehavior = 'UNPROVEN' } | ConvertTo-Json -Depth 15 | Set-Content -LiteralPath $Output
