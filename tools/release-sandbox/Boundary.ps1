# Add-Content opens for read too, which Sandbox mapped folders refuse ("Stream was not readable").
function Add-GateLine([string]$Path, [Parameter(ValueFromPipeline)][string]$Line) { process { [IO.File]::AppendAllText($Path, $Line + [Environment]::NewLine) } }
function Invoke-GateSdk($exe, $arguments, $name) {
    & $exe @arguments --json > "$run\$name.json" 2> "$run\$name.stderr.txt"
    $code = $LASTEXITCODE
    @{ name = $name; argv = $arguments; executable = $exe; sha256 = (Get-FileHash $exe).Hash; exitCode = $code } | ConvertTo-Json -Compress | Add-GateLine "$run\commands.jsonl"
    return Get-Content "$run\$name.json" -Raw | ConvertFrom-Json
}
function Test-GateLegacyUpdater($config) {
    # Only the released outgoing hosts use the Revit restoration plan and _update journal.
    return $config.previousVersion -cmatch '^0\.7\.4[3-7]$'
}
function AssertCandidate($plan, $config, [long]$candidateLength) {
    $msi = @($config.files | Where-Object role -eq 'candidateMsi')[0]
    if (($plan.available -isnot [bool]) -or !$plan.available -or $plan.current -ne $config.previousVersion -or $plan.latest -ne $config.candidateVersion -or $plan.msi.digest -ne ('sha256:' + $msi.sha256.ToLowerInvariant()) -or $plan.msi.size -ne $candidateLength) { throw 'Published feed does not offer the exact expected candidate.' }
    if ($plan.blockers -isnot [array] -or $plan.blockers.Count) { throw 'Expected an explicit empty update blocker list.' }
    if (Test-GateLegacyUpdater $config) {
        if ($plan.quiet -isnot [bool] -or !$plan.quiet -or @($plan.revits).Count -or @($plan.effects.close).Count -or
            @($plan.effects.restartYears).Count -or @($plan.effects.reopen).Count) { throw 'Expected a quiet predecessor plan without Revit effects.' }
    } elseif ($plan.PSObject.Properties.Name -match '^(revits|quiet|effects)$') { throw 'Unexpected predecessor fields in current plan.' }
}
function AssertTerminal($receipt) {
    if ($receipt.state -ne 'ok' -or @($receipt.legs | Where-Object { $_.status -in 'failed', 'refused', 'warning' }).Count -or !@($receipt.legs | Where-Object { $_.name -eq 'install' -and $_.status -eq 'ok' -and $_.exitCode -in 0, 3010 }).Count -or !@($receipt.legs | Where-Object { $_.name -eq 'done' -and $_.status -eq 'ok' }).Count) { throw 'Update has no successful terminal installation/restoration receipt.' }
}

function Test-GateMachinePending($map) {
    $machine = $map.machine
    # Match the initialized, unread census. An error or partial read is a terminal observation.
    return $map.map -and $map.sources -and $machine.observedAtUtc -and
        $machine.PSObject.Properties.Name -contains 'host' -and $null -eq $machine.host -and
        $machine.legs -is [pscustomobject] -and @($machine.legs.PSObject.Properties).Count -eq 0 -and
        $machine.revit.PSObject.Properties.Name -contains 'years' -and $null -eq $machine.revit.years -and
        $machine.revit.PSObject.Properties.Name -contains 'sessions' -and $null -eq $machine.revit.sessions -and
        $machine.revit.unclassifiedAttachments -is [array] -and $machine.revit.unclassifiedAttachments.Count -eq 0 -and
        $map.PSObject.Properties.Name -notcontains 'sessions'
}

function Assert-GateMachineRead($machine, $observed) {
    $start = [datetimeoffset]$observed.processStartUtc
    foreach ($key in 'host', 'years', 'sessions') {
        $leg = $machine.legs.$key
        if (!$leg.observedAtUtc -or $leg.error -or [datetimeoffset]$leg.observedAtUtc -lt $start) {
            throw "Installed pe_find could not read fresh $key. $($leg.error)"
        }
    }
    if ($machine.host.process.pid -ne $observed.pid -or $machine.host.instanceId -ne $observed.instanceId -or
        !$machine.host.process.processStartUtc -or
        [math]::Abs(([datetimeoffset]$machine.host.process.processStartUtc - $start).TotalMilliseconds) -gt 2000) {
        throw 'Installed pe_find reports a different host than the running service.'
    }
    if ($machine.revit.years -isnot [array] -or $machine.revit.years.Count -ne 0) {
        throw 'Installed pe_find did not return an empty Revit year list.'
    }
    if ($machine.revit.sessions -isnot [array] -or $machine.revit.sessions.Count -ne 0) {
        throw 'Installed pe_find did not return an empty Revit session list.'
    }
}
function Assert-GateNoRevitCapabilityMap($map) {
    # Current discovery owns sessions under machine.revit; the owner's ruling also permits the prior top-level field.
    $nested = $map.machine.revit.PSObject.Properties.Name -contains 'sessions'
    $sessions = if ($nested) { ,$map.machine.revit.sessions } else { ,$map.sessions }
    if (!$map.map -or !$map.sources -or $sessions -isnot [array] -or $sessions.Count -ne 0) {
        throw 'Expected a real no-Revit capability map.'
    }
}

function Invoke-GateMcpRead([string]$BaseUrl, [string]$Output, $Observed, [scriptblock]$AssertHostIdentity) {
    $headers = @{ 'x-pe-runtime-service' = 'host'; Accept = 'application/json, text/event-stream' }
    $sessionId = $null; $failure = $null; $cleanupFailed = $false
    function Rpc($name, $body, [int]$timeoutSeconds = 30) {
        $request = $body | ConvertTo-Json -Depth 15 -Compress
        $request | Set-Content "$Output\$name.request.json"
        $response = Invoke-WebRequest "$BaseUrl/pe/mcp" -Method Post -UseBasicParsing -Headers $headers -ContentType 'application/json' -Body $request -TimeoutSec $timeoutSeconds
        $response.Content | Set-Content "$Output\$name.response.json"
        @{ method = 'POST'; url = "$BaseUrl/pe/mcp"; headers = $headers; status = $response.StatusCode; requestId = $body.id; atUtc = [datetime]::UtcNow.ToString('o') } | ConvertTo-Json -Depth 5 -Compress | Add-GateLine "$Output\mcp-http.jsonl"
        return $response
    }
    try {
        $init = Rpc 'initialize' @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'installed-boundary-proof'; version = '1' } } }
        $sessionIds = @($init.Headers['mcp-session-id'])
        if ($sessionIds.Count -eq 1) { $sessionId = [string]$sessionIds[0] }
        if ($sessionId) { $headers['mcp-session-id'] = $sessionId; $headers['mcp-protocol-version'] = '2025-11-25' }
        $initial = $init.Content | ConvertFrom-Json
        if ($init.StatusCode -ne 200 -or $initial.jsonrpc -ne '2.0' -or $initial.error -or $initial.id -ne 1 -or $initial.result.protocolVersion -ne '2025-11-25' -or !$sessionId) { throw 'MCP initialization failed.' }
        $notification = Rpc 'initialized' @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
        if ($notification.StatusCode -ne 202) { throw 'MCP initialized notification was not accepted.' }
        $window = [Diagnostics.Stopwatch]::StartNew()
        $requestId = 2
        while ($true) {
            if ($AssertHostIdentity) { & $AssertHostIdentity }
            $remaining = 30 - $window.Elapsed.TotalSeconds
            if ($remaining -le 0) { throw 'Installed pe_find census stayed pending for 30 seconds.' }
            $name = if ($requestId -eq 2) { 'find' } else { "find-$requestId" }
            $response = Rpc $name @{ jsonrpc = '2.0'; id = $requestId; method = 'tools/call'; params = @{ name = 'pe_find'; arguments = @{} } } ([int][math]::Ceiling($remaining))
            $answer = $response.Content | ConvertFrom-Json
            if ($response.StatusCode -ne 200 -or $answer.jsonrpc -ne '2.0' -or $answer.error -or $answer.id -ne $requestId -or $answer.result.isError) { throw ('Installed MCP pe_find failed: ' + $response.Content) }
            $content = @($answer.result.content | Where-Object type -eq 'text')
            if ($content.Count -ne 1) { throw 'One structured capability map required.' }
            $map = $content[0].text | ConvertFrom-Json
            if ($AssertHostIdentity) { & $AssertHostIdentity }
            if ($window.Elapsed.TotalSeconds -ge 30) { throw 'Installed pe_find census exceeded its 30-second observation window.' }
            if (!$Observed -or !(Test-GateMachinePending $map)) { break }
            $requestId++
            Start-Sleep -Milliseconds ([int][math]::Min(1000, [math]::Max(0, (30 - $window.Elapsed.TotalSeconds) * 1000)))
        }
        if ($Observed) { Assert-GateMachineRead $map.machine $Observed }
        Assert-GateNoRevitCapabilityMap $map
        $map | ConvertTo-Json -Depth 30 | Set-Content "$Output\capability-map.json"
    } catch { $failure = $_.Exception.Message } finally {
        if ($sessionId) {
            try {
                $closed = Invoke-WebRequest "$BaseUrl/pe/mcp" -Method Delete -UseBasicParsing -Headers $headers -TimeoutSec 10
                @{ method = 'DELETE'; url = "$BaseUrl/pe/mcp"; headers = $headers; status = $closed.StatusCode } | ConvertTo-Json -Depth 5 | Set-Content "$Output\session-close.json"
                if ($closed.StatusCode -ne 200) { throw "MCP session close returned $($closed.StatusCode)." }
            } catch { $cleanupFailed = $true; $failure = (($failure, ('MCP cleanup failed: ' + $_.Exception.Message) | Where-Object { $_ }) -join '; ') }
        }
    }
    @{ state = $(if ($failure) { 'UNPROVEN' } else { 'PROVEN' }); lane = 'mcp-read-protocol'; reason = $failure; cleanupFailed = $cleanupFailed; tool = 'pe_find'; inference = 'not invoked' } | ConvertTo-Json | Set-Content "$Output\protocol-result.json"
    if ($failure) { throw $failure }
}

function Assert-GateConsoleEvents($events, [string]$InstallRoot) {
    if (@($events | Where-Object { $_.Window.Displayed -and @($_.Ancestry | Where-Object { $_.Executable -like ($InstallRoot.TrimEnd('\') + '\*') }).Count }).Count) { throw 'Displayed product console in observer drain' }
}
