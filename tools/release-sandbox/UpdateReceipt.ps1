# The SDK owns the update journal (sealed .legs\ files, formerly .legs.jsonl) and its parser.
# This observer reads only the started receipt's identity and stub, never installer-written files
# while the stub lives, then takes the verdict from the installed SDK's own op result.
function Read-GateUpdateStart([string]$Directory, [string]$RequestId, [string]$PlanId) {
    if ($RequestId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') { throw 'Noncanonical update request' }
    if (![IO.Directory]::Exists($Directory)) { return $null }
    $files = @([IO.Directory]::GetFiles($Directory, $RequestId + '.*.started.json'))
    if (!$files.Count) { return $null }
    if ($files.Count -ne 1) { throw 'Ambiguous started receipt for actual admission' }
    # Share delete so the SDK's atomic replace never fails because this observer is reading.
    try {
        $stream = [IO.File]::Open($files[0], [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xffff) -in 2,32,33) { return $null }
        throw
    }
    $reader = New-Object IO.StreamReader($stream)
    try { $started = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($started.requestId -ne $RequestId -or $started.key -ne 'update.apply') { throw 'Raw update receipt identity mismatch' }
    # OpReceipt.Begin publishes identity first. The updater adds its body atomically afterward.
    if ($null -eq $started.body) { return $null }
    if ($started.body.requestId -ne $RequestId -or $started.body.planId -ne $PlanId -or $started.body.receiptPath -ne $files[0]) { throw 'Raw update receipt identity mismatch' }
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
        $Envelope.result.requestId -eq $RequestId -and $response.requestId -eq $RequestId -and $response.key -eq 'update.apply' -and
        $response.verdict -eq 'ok' -and $terminal.requestId -eq $RequestId -and $terminal.planId -eq $PlanId -and
        $terminal.outcome.installation -eq 'ok' -and $terminal.outcome.successor -eq 'ok' -and
        ($terminal.timingsStatus -eq 'none' -or ($terminal.timingsStatus -eq 'published' -and $null -ne $terminal.timings))
}

function Save-GateUpdateReceipt([string]$Directory, [string]$RequestId, [string]$Output) {
    New-Item -ItemType Directory $Output -Force | Out-Null
    $group = @(Get-ChildItem -LiteralPath $Directory -Filter ($RequestId + '.*'))
    if (!@($group | Where-Object Name -like '*.started.json').Count) { throw 'Raw started receipt missing after terminal result' }
    $group | Copy-Item -Destination $Output -Recurse
}
