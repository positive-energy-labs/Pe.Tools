function New-GateStagedPlan($Config, [string]$InstallRoot, [string]$MsiPath, [int]$Port) {
    if ($env:PE_SESSION_FILES_ROOT) { throw 'A staged update requires the canonical SDK session root.' }
    $msi = @($Config.files | Where-Object role -eq 'candidateMsi')[0]
    $file = Get-Item -LiteralPath $MsiPath
    if ($file.Name -cne $msi.name -or (Get-FileHash -LiteralPath $file.FullName).Hash -ne $msi.sha256) {
        throw 'Staged plan MSI differs from the admitted artifact.'
    }
    $url = "http://127.0.0.1:$Port"
    $plan = [ordered]@{
        planId = [guid]::NewGuid().ToString()
        observedAtUtc = [datetime]::UtcNow.ToString('o')
        product = 'Pe.Tools'
        current = $Config.previousVersion
        latest = $Config.candidateVersion
        available = $true
        msi = @{ name = $msi.name; url = "$url/$($msi.name)"; digest = 'sha256:' + $msi.sha256.ToLowerInvariant(); size = $file.Length }
        feed = "$url/staged-local"
        installedRoot = $InstallRoot
        blockers = @()
    }
    if (Test-GateLegacyUpdater $Config) {
        $plan.revits = @()
        $plan.effects = @{ close = @(); reopen = @(); restartYears = @() }
        $plan.quiet = $true
    }
    return [pscustomobject]$plan
}

function Save-GateStagedPlan($Plan, [string]$Directory) {
    $dir = New-Item -ItemType Directory -Force -Path $Directory
    $path = Join-Path $dir.FullName ($Plan.planId + '.plan.json')
    $temp = "$path.tmp"
    [IO.File]::WriteAllText($temp, ($Plan | ConvertTo-Json -Depth 10))
    [IO.File]::Move($temp, $path)
    return $path
}

function Invoke-GateStagedUpdate {
    NoRevit
    $claim = Get-Content -LiteralPath "$root\state\service\host.json" -Raw | ConvertFrom-Json
    Check 'Staged command targets the observed host' ($claim.pid -eq $before.pid -and $claim.instanceId -ceq $before.instanceId) $before.pid
    $context = Get-Content -LiteralPath "$root\state\service\host.context" -Raw
    if ([string]::IsNullOrWhiteSpace($context)) { throw 'Installed host context is unavailable.' }

    $statePath = Join-Path $root 'state\host-update.json'
    Check 'Fresh predecessor has no admission' (!(Test-Path -LiteralPath $statePath)) $statePath

    # The asset server lives outside the installed root so the MSI can replace its Node binary.
    $scratch = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('PeStaged-' + [guid]::NewGuid()))
    $node = Join-Path $scratch.FullName 'node.exe'
    Copy-Item -LiteralPath (Join-Path $root 'bin\runtime\node.exe') -Destination $node
    $portPath = Join-Path $scratch.FullName 'port.txt'
    $arguments = '"{0}" "{1}" "{2}"' -f (Join-Path $inputRoot 'staged-asset.mjs'), $local.candidate, $portPath
    $server = Start-Process $node -ArgumentList $arguments -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput "$run\staged-asset.stdout.txt" -RedirectStandardError "$run\staged-asset.stderr.txt"
    try {
        $deadline = [datetime]::UtcNow.AddSeconds(15)
        $port = 0
        do {
            if ($server.HasExited) { throw "Staged asset server exited ($($server.ExitCode))." }
            if (Test-Path -LiteralPath $portPath) {
                [void][int]::TryParse((Get-Content -LiteralPath $portPath -Raw), [ref]$port)
            }
            if (!$port) { Start-Sleep -Milliseconds 100 }
        } while (!$port -and [datetime]::UtcNow -lt $deadline)
        if ($port -lt 1 -or $port -gt 65535) { throw 'Staged asset server did not publish its loopback port.' }

        $plan = New-GateStagedPlan $config $root $local.candidate $port
        AssertCandidate $plan $config $plan.msi.size
        $planDirectory = Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\sessions\updates'
        $planPath = Save-GateStagedPlan $plan $planDirectory
        $archive = New-Item -ItemType Directory -Force -Path (Join-Path $run 'updates')
        Copy-Item -LiteralPath $planPath -Destination $archive.FullName
        $planHash = (Get-FileHash -LiteralPath $planPath).Hash
        $watchStarted = [datetime]::UtcNow
        $body = @{ planId = $plan.planId } | ConvertTo-Json -Compress
        $body | Set-Content -LiteralPath "$run\staged-command.json"
        NoRevit
        $reply = $null
        try {
            $reply = Invoke-WebRequest "http://127.0.0.1:$($claim.port)/host/update" -Method Post `
                -Headers @{ 'x-pe-context' = $context.Trim() } -ContentType 'application/json' -Body $body `
                -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180
        } catch [Net.WebException] {
            # Host shutdown can close the transport after the command has already been persisted.
            if ($_.Exception.Response -or $_.Exception.Status -notin 'ConnectionClosed','KeepAliveFailure','ReceiveFailure','Timeout') { throw }
            @{ transport = [string]$_.Exception.Status } | ConvertTo-Json | Set-Content -LiteralPath "$run\staged-command-transport.json"
        }
        if ($reply) {
            $answer = $reply.Content | ConvertFrom-Json
            $answer | Select-Object accepted,status,requestId,planId | ConvertTo-Json | Set-Content -LiteralPath "$run\staged-command-response.json"
            Check 'Staged host command accepted' ($reply.StatusCode -eq 202 -and $answer.accepted -eq $true -and $answer.planId -ceq $plan.planId) $reply.StatusCode
        }

        $admission = Read-GateRecord $statePath
        AssertAutomaticAdmission $admission $plan $config $plan.msi.size $root $watchStarted @() ([datetime]$before.processStartUtc) $plan.feed
        Check 'Host admitted the command surface' ($admission.source -ceq 'command') $admission.source
        if ($reply) { Check 'HTTP reply matches durable attempt' ($answer.requestId -ceq $admission.requestId) $admission.requestId }
        Check 'Staged plan unchanged at admission' ((Get-FileHash -LiteralPath $planPath).Hash -ceq $planHash) $planHash
        $binding = [pscustomobject]@{ requestId = $admission.requestId; planId = $plan.planId; planHash = $planHash; directory = $planDirectory }
        @{ requestId = $binding.requestId; planId = $plan.planId; actualPlanHash = $planHash; candidateSha256 = $candidate[0].sha256; sourceRevision = $sourceReceipt.sourceRevision } |
            ConvertTo-Json | Set-Content -LiteralPath "$run\bound-staged-admission.json"
        $terminal = Wait-GateUpdate $binding
        return [pscustomobject]@{ binding = $binding; terminal = $terminal }
    } finally {
        if (!$server.HasExited) { $server.Kill() }
        $server.WaitForExit()
        $server.Dispose()
    }
}
