function Test-GateTimingRecord($record, [string]$requestId) {
    if ($record.requestId -cne $requestId -or $record.timings -isnot [array] -or $record.installerActions -isnot [array]) { return $false }
    foreach ($row in $record.timings) {
        if ($null -eq $row -or $row.phase -isnot [string] -or $row.status -cnotin 'measured','failed','skipped','unobserved') { return $false }
        foreach ($key in 'observedAtUtc','detail','durationMs','fileCount') {
            if (!$row.PSObject.Properties[$key]) { return $false }
            $value = $row.$key
            if ($null -eq $value) { continue }
            if ($key -in 'observedAtUtc','detail') {
                if ($value -isnot [string]) { return $false }
            } elseif (($value -isnot [int] -and $value -isnot [long]) -or $value -lt 0) { return $false }
        }
    }
    foreach ($action in $record.installerActions) {
        if ($action.name -isnot [string] -or ($action.durationMs -isnot [int] -and $action.durationMs -isnot [long]) -or $action.durationMs -lt 0) { return $false }
    }
    $next = $record.successor
    if ($null -ne $next -and (
        ($next.pid -isnot [int] -and $next.pid -isnot [long]) -or $next.pid -le 0 -or
        $next.instanceId -isnot [string] -or $next.instanceId -notmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' -or
        $next.hostStartedUtc -isnot [string] -or $next.hostStartedTicks -isnot [string] -or $next.hostStartedTicks -notmatch '^\d{1,20}$' -or
        ($next.frequency -isnot [int] -and $next.frequency -isnot [long]) -or $next.frequency -le 0 -or
        $next.pageRequested -isnot [bool] -or $next.revitSessions -isnot [array] -or
        @($next.revitSessions | Where-Object { $_ -isnot [string] }).Count)) { return $false }
    return $true
}

function Read-GateUpdateReceipt([string]$Directory, [string]$RequestId, [string]$PlanId, [string]$Output) {
    if ($RequestId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') { throw 'Noncanonical update request' }
    if (![IO.Directory]::Exists($Directory)) { return $null }
    $files = @([IO.Directory]::GetFiles($Directory, $RequestId + '.*.started.json'))
    if (!$files.Count) { return $null }
    if ($files.Count -ne 1) { throw 'Ambiguous started receipt for actual admission' }
    $startedPath = $files[0]
    $started = [IO.File]::ReadAllText($startedPath) | ConvertFrom-Json
    if ($started.requestId -ne $RequestId -or $started.key -ne 'update.apply' -or $started.body.requestId -ne $RequestId -or $started.body.planId -ne $PlanId -or $started.body.receiptPath -ne $startedPath) { throw 'Raw update receipt identity mismatch' }
    [IO.Directory]::CreateDirectory($Output) | Out-Null
    [IO.File]::Copy($startedPath, (Join-Path $Output 'started.json'), $true)
    $legs = @($started.body.legs)
    $timingPath = $startedPath + '.timings.json'
    if ([IO.File]::Exists($timingPath)) {
        try {
            $timingText = [IO.File]::ReadAllText($timingPath)
            $timings = $timingText | ConvertFrom-Json -ErrorAction Stop
            if (Test-GateTimingRecord $timings $RequestId) {
                [IO.File]::WriteAllText((Join-Path $Output 'timings.json'), $timingText)
            }
        } catch { } # Optional diagnostics never decide the journal verdict.
    }
    if ([IO.File]::Exists($startedPath + '.msi.log')) {
        [IO.File]::Copy($startedPath + '.msi.log', (Join-Path $Output 'update.msi.log'), $true)
    }
    $legsPath = $startedPath + '.legs.jsonl'
    if ([IO.File]::Exists($legsPath)) {
        $stream = [IO.File]::Open($legsPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        $reader = New-Object IO.StreamReader($stream)
        try { $raw = $reader.ReadToEnd() } finally { $reader.Dispose() }
        [IO.File]::WriteAllText((Join-Path $Output 'legs.jsonl'), $raw)
        # A writer may be appending the last line. Only newline-terminated records are authoritative.
        $lines = $raw.Split([char]10)
        for ($index = 0; $index -lt $lines.Length - 1; $index++) {
            if (!$lines[$index].Trim()) { continue }
            $leg = $lines[$index] | ConvertFrom-Json
            if (!$leg.name -or $leg.status -notin 'started', 'ok', 'failed', 'refused', 'warning', 'waiting', 'unproven') { throw 'Malformed updater leg' }
            $legs += $leg
        }
    }
    $receipt = $started.body
    $receipt.legs = $legs
    $receipt.state = 'running'
    if (@($legs | Where-Object status -in 'failed', 'refused', 'warning').Count) { $receipt.state = 'failed' }
    elseif (@($legs | Where-Object { $_.name -eq 'done' -and $_.status -eq 'ok' }).Count) { $receipt.state = 'ok' }
    return $receipt
}
