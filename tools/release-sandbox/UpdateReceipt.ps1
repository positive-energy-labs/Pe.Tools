function Read-GateRecord([string]$Path) {
    # Share delete so the SDK's atomic replace never fails because this observer is reading.
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xffff) -in 2,32,33) { return $null }
        throw
    }
    $reader = New-Object IO.StreamReader($stream)
    try { return $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
}

function Assert-GateProgressIdentity($record,$binding) {
    Assert-GateAttempt $record.requestId $record.planId
    if ($record.requestId -cne $binding.requestId -or $record.planId -cne $binding.planId) { throw 'Progress belongs to a different attempt' }
    # The initial admission precedes plan verification. A successful handoff always has the digest.
    if ($null -ne $record.planSha256 -or $record.state -ceq 'ok') {
        if ($record.planSha256 -isnot [string] -or $record.planSha256 -cnotmatch '^[A-F0-9]{64}\z' -or
            $record.planSha256 -cne $binding.planHash) { throw 'Progress does not bind the archived plan' }
    }
}

function Assert-GateProgress($record,$binding,$before) {
    Assert-GateProgressIdentity $record $binding
    $wait = @($record.waitFor | Where-Object { $_.pid -eq $before.pid -and
        ([datetime]$_.processStartUtc).ToUniversalTime() -eq ([datetime]$before.processStartUtc).ToUniversalTime() })
    if ($record.state -isnot [string] -or $record.state -cne 'ok' -or $null -ne $record.code -or
        $record.effect.state -cne 'effect-observed' -or $record.effect.name -cne 'update.apply' -or
        ($record.phases.phase -join ',') -cne 'admission,download,dispatch,handoff,install,successor,done' -or
        $wait.Count -ne 1 -or $record.stub.pid -le 0 -or $record.installer.pid -le 0 -or
        ($record.exitCode -isnot [int] -and $record.exitCode -isnot [long]) -or $record.exitCode -notin 0,3010 -or
        $record.timings.successor.pid -le 0 -or !$record.timings.successor.instanceId -or !$record.timings.successor.processStartUtc) {
        throw "Unverified update installation or successor: $($record.state) $($record.code)"
    }
}

# The SDK owns the update journal (sealed .legs\ files, formerly .legs.jsonl) and its parser.
# This observer reads only the started receipt's identity and stub, never installer-written files
# while the stub lives, then takes the verdict from the installed SDK's own op result.
function Read-GateUpdateStart([string]$Directory, [string]$RequestId, [string]$PlanId) {
    Assert-GateAttempt $RequestId $PlanId
    if (![IO.Directory]::Exists($Directory)) { return $null }
    $files = @([IO.Directory]::GetFiles($Directory, $RequestId + '.*.started.json'))
    if (!$files.Count) { return $null }
    if ($files.Count -ne 1) { throw 'Ambiguous started receipt for actual admission' }
    $started = Read-GateRecord $files[0]
    if (!$started) { return $null }
    if ($started.requestId -cne $RequestId -or $started.key -ne 'update.apply') { throw 'Raw update receipt identity mismatch' }
    # OpReceipt.Begin publishes identity first. The updater adds its body atomically afterward.
    if ($null -eq $started.body) { return $null }
    if ($started.body.requestId -cne $RequestId -or $started.body.planId -cne $PlanId -or $started.body.receiptPath -ne $files[0]) { throw 'Raw update receipt identity mismatch' }
    return $started
}

function Test-GateProcessAlive($Identity) {
    if ($Identity.pid -le 0 -or !$Identity.processStartUtc) { throw 'Incomplete updater process identity' }
    $start = ([datetime]$Identity.processStartUtc).ToUniversalTime()
    try {
        $process = Get-Process -Id $Identity.pid -ErrorAction Stop
    } catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
        if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return $false }
        throw
    }
    try {
        return [math]::Abs(($process.StartTime.ToUniversalTime() - $start).TotalMilliseconds) -le 2000
    } catch [InvalidOperationException] {
        return $false
    } catch [ComponentModel.Win32Exception] {
        # A recycled PID may now refer to a privileged process. The installed SDK
        # must still prove the exact request and a successful terminal result.
        if ($_.Exception.NativeErrorCode -in 5,87) { return $false }
        throw
    } finally { $process.Dispose() }
}

function Test-GateUpdateResult($Envelope, [string]$RequestId, [string]$PlanId) {
    $response = $Envelope.result.response
    $terminal = $response.result
    try { AssertTerminal $terminal } catch { return $false }
    # The SDK reports incomplete recovery or a lost stub as a diagnostic beside the verdict.
    return $Envelope.exitCode -eq 0 -and !@($Envelope.diagnostics).Count -and $Envelope.result.state -eq 'ok' -and
        $Envelope.result.requestId -ceq $RequestId -and $response.requestId -ceq $RequestId -and $response.key -eq 'update.apply' -and
        $response.verdict -eq 'ok' -and $terminal.requestId -ceq $RequestId -and $terminal.planId -ceq $PlanId -and
        $terminal.outcome.installation -eq 'ok' -and $terminal.outcome.successor -eq 'ok' -and
        ($terminal.timingsStatus -eq 'none' -or ($terminal.timingsStatus -eq 'published' -and $null -ne $terminal.timings))
}

function Save-GateUpdateReceipt([string]$Directory, [string]$RequestId, [string]$Output) {
    New-Item -ItemType Directory $Output -Force | Out-Null
    $group = @(Get-ChildItem -LiteralPath $Directory -Filter ($RequestId + '.*'))
    if (!@($group | Where-Object Name -like '*.started.json').Count) { throw 'Raw started receipt missing after terminal result' }
    $group | Copy-Item -Destination $Output -Recurse
}
