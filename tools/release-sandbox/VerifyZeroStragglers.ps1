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
$serverPid = [int]$claim.pid

function Get-ProcessTable {
    $rows = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CreationDate
    $byPid = @{}
    foreach ($row in $rows) { $byPid[[int]$row.ProcessId] = $row }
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
            $childPid = [int]$entry.ProcessId
            if ([int]$entry.ParentProcessId -eq $current -and $visited.Add($childPid)) {
                $result.Add($entry)
                $queue.Enqueue($childPid)
            }
        }
    }
    return $result
}

$before = Get-ProcessTable
if (!$before.ContainsKey($serverPid)) { throw "Claimed Node server PID $serverPid is not running." }
$server = $before[$serverPid]
if ($server.ExecutablePath -ne $nodeExe) {
    throw "Claimed server PID $serverPid executable '$($server.ExecutablePath)' != '$nodeExe'."
}
$shimPid = [int]$server.ParentProcessId
if (!$before.ContainsKey($shimPid) -or $before[$shimPid].ExecutablePath -ne $hostExe) {
    throw "Expected Pe.Host.exe parent for Node PID $serverPid; found parent PID $shimPid ($($before[$shimPid].ExecutablePath))."
}

$tracked = @(Get-Descendants $before $shimPid)
$trackedIds = @($tracked | ForEach-Object { [int]$_.ProcessId })
if ($trackedIds -notcontains $serverPid) { throw "Node server PID $serverPid missing from Pe.Host.exe descendant set." }

# Hard-kill the launcher shim (simulates crash / TerminateProcess, bypassing graceful /admin/shutdown).
Stop-Process -Id $shimPid -Force -ErrorAction Stop

$deadline = [datetime]::UtcNow.AddSeconds($TimeoutSeconds)
$stragglers = @()
do {
    $after = Get-ProcessTable
    $stragglers = @()
    foreach ($item in $tracked) {
        $pidToCheck = [int]$item.ProcessId
        if ($after.ContainsKey($pidToCheck) -and $after[$pidToCheck].CreationDate -eq $item.CreationDate) {
            $stragglers += @{
                pid = $pidToCheck
                parentPid = [int]$after[$pidToCheck].ParentProcessId
                name = $after[$pidToCheck].Name
                executable = $after[$pidToCheck].ExecutablePath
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
            pid = [int]$_.ProcessId
            parentPid = [int]$_.ParentProcessId
            name = $_.Name
            executable = $_.ExecutablePath
        }
    })
    stragglers = $stragglers
    passed = ($stragglers.Count -eq 0)
}
$report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Output
if ($stragglers.Count -gt 0) {
    throw "Stragglers survived hard-kill of Pe.Host.exe ($shimPid): $(($stragglers | ForEach-Object { "$($_.name)($($_.pid))" }) -join ', ')"
}
