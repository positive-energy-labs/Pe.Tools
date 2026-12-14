param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][string]$Output,
    [int]$TimeoutSeconds = 10
)
$ErrorActionPreference = 'Stop'

# P34 straggler witness: record Pe.Host.exe, its Node server child, Tray, and every live descendant
# whose ancestry includes Pe.Host.exe or Node, hard-kill Pe.Host.exe, and assert zero descendants survive.
$root = [System.IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$hostExe = Join-Path $root 'bin\host\Pe.Host.exe'
$nodeExe = Join-Path $root 'bin\runtime\node.exe'
$claimPath = Join-Path $root 'state\service\host.json'
if (!(Test-Path -LiteralPath $claimPath)) { throw "Service receipt not found: $claimPath" }

$claim = Get-Content -LiteralPath $claimPath -Raw | ConvertFrom-Json
$shimPid = [int]$claim.pid
if (!('PeConsoleObserver' -as [type])) { Add-Type -Path "$PSScriptRoot\Windows.cs" }

function Get-ProcessTable {
    $byPid = @{}
    foreach ($row in [PeConsoleObserver]::ReadProcesses()) { $byPid[[int]$row.Pid] = $row }
    return $byPid
}

function Get-Descendants([hashtable]$ByPid, [int]$RootPid) {
    $visited = [System.Collections.Generic.HashSet[int]]::new()
    $queue = [System.Collections.Generic.Queue[int]]::new()
    $queue.Enqueue($RootPid)
    $result = [System.Collections.Generic.List[object]]::new()
    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        foreach ($entry in $ByPid.Values) {
            $childPid = [int]$entry.Pid
            if ([int]$entry.ParentPid -eq $current -and $visited.Add($childPid)) {
                $result.Add($entry)
                $queue.Enqueue($childPid)
            }
        }
    }
    return $result
}

$before = Get-ProcessTable
$launcher = $before[$shimPid]
if (!$launcher -or $claim.lane -ne 'installed' -or $claim.executablePath -ne $hostExe -or
    $launcher.Executable -ne $hostExe -or !$launcher.StartUtc -or
    [math]::Abs(([datetimeoffset]::Parse($launcher.StartUtc) - [datetimeoffset]::Parse($claim.processStartUtc)).TotalSeconds) -gt 2) {
    throw "Claimed launcher PID $shimPid does not match the installed host path and process start."
}
$servers = @($before.Values | Where-Object { $_.ParentPid -eq $shimPid -and $_.Executable -eq $nodeExe })
if ($servers.Count -ne 1) { throw "Expected one installed Node server child of Pe.Host.exe ($shimPid)." }
$serverPid = [int]$servers[0].Pid

$tracked = @(Get-Descendants $before $shimPid)
$trackedIds = @($tracked | ForEach-Object { [int]$_.Pid })
if ($trackedIds -notcontains $serverPid) { throw "Node server PID $serverPid missing from Pe.Host.exe descendant set." }
if (@($tracked | Where-Object { !$_.StartUtc }).Count) { throw 'A tracked descendant has no process start to verify.' }

# Hard-kill the launcher shim (simulates crash / TerminateProcess, bypassing graceful /admin/shutdown).
Stop-Process -Id $shimPid -Force -ErrorAction Stop

$deadline = [datetime]::UtcNow.AddSeconds($TimeoutSeconds)
$stragglers = @()
do {
    $after = Get-ProcessTable
    $stragglers = @()
    foreach ($item in $tracked) {
        $pidToCheck = [int]$item.Pid
        if ($after.ContainsKey($pidToCheck) -and (!$after[$pidToCheck].StartUtc -or $after[$pidToCheck].StartUtc -eq $item.StartUtc)) {
            $stragglers += @{
                pid = $pidToCheck
                parentPid = [int]$after[$pidToCheck].ParentPid
                name = $after[$pidToCheck].Name
                executable = $after[$pidToCheck].Executable
            }
        }
    }
    if ($stragglers.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
} while ([datetime]::UtcNow -lt $deadline)

$report = @{
    observedAtUtc = [datetime]::UtcNow.ToString('o')
    installRoot = $root
    killedShimPid = $shimPid
    serverPid = $serverPid
    trackedBeforeKill = @($tracked | ForEach-Object {
        @{
            pid = [int]$_.Pid
            parentPid = [int]$_.ParentPid
            name = $_.Name
            executable = $_.Executable
        }
    })
    stragglers = $stragglers
    passed = ($stragglers.Count -eq 0)
}
$report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Output
if ($stragglers.Count -gt 0) {
    throw "Stragglers survived hard-kill of Pe.Host.exe ($shimPid): $(($stragglers | ForEach-Object { "$($_.name)($($_.pid))" }) -join ', ')"
}
