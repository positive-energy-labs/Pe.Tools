function Wait-GateAutomaticAdmission {
    $claim=Get-Content "$root\state\service\host.json" -Raw | ConvertFrom-Json;$base='http://127.0.0.1:'+$claim.port
    $length=(Get-Item (Join-Path $inputRoot $candidate[0].name)).Length
    # The host atomically persists admission BEFORE SDK child effects. Bind its actual SDK plan,
    # never a planId from this observer's separate feed check or a forced recheck response.
    Check 'No redirected SDK root' (!$env:PE_SESSION_FILES_ROOT) $env:PE_SESSION_FILES_ROOT
    $planDirectory=Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\sessions\updates'
    $statePath=Join-Path $root 'state\host-update.json'
    $watchStarted=[datetime]::UtcNow; $baselineRequestIds=@()
    if (Test-Path $statePath) {
        Copy-Item $statePath "$run\baseline-host-update.json"
        $baseline=Get-Content "$run\baseline-host-update.json" -Raw | ConvertFrom-Json
        $baselineRequestIds+= $baseline.requestId
        Assert-GateAttempt $baseline.requestId $baseline.planId
        $prior=$baseline.receipt
        if (!$prior -and !(Test-GateLegacyUpdater $config)) {
            $prior=Read-GateRecord (Join-Path $planDirectory ($baseline.requestId+'.progress.json'))
        }
        Check 'No active prior host admission' ($prior.requestId -ceq $baseline.requestId -and $prior.planId -ceq $baseline.planId -and
            $prior.state -cin 'ok','failed','refused','abandoned') $baseline
    }
    @{watchStartedUtc=$watchStarted.ToString('o');hostPid=$before.pid;hostStartUtc=$before.processStartUtc;instanceId=$before.instanceId;baselineRequestIds=$baselineRequestIds} | ConvertTo-Json -Depth 5 | Set-Content "$run\watch-start.json"
    $productManifest=Get-Content $manifest -Raw | ConvertFrom-Json
    $feed='https://api.github.com/repos/'+$productManifest.releases+'/releases/latest'
    $deadline=[datetime]::UtcNow.AddMinutes(15);$index=0;$recheckDue=[datetime]::MinValue
    do {
        NoRevit
        if (Test-Path $statePath) {
            Copy-Item $statePath "$run\admission-$index.json"
            $state=Get-Content "$run\admission-$index.json" -Raw | ConvertFrom-Json
            if ($state.requestId -and $baselineRequestIds -notcontains $state.requestId) {
                Assert-GateAttempt $state.requestId $state.planId
                $planPath=Join-Path $planDirectory ($state.planId+'.plan.json')
                Check 'Actual admission SDK plan exists' (Test-Path $planPath) $planPath
                $archive=New-Item -ItemType Directory -Force (Join-Path $run 'updates')
                $verified=Join-Path $archive.FullName ($state.planId+'.plan.json')
                Copy-Item -LiteralPath $planPath -Destination $verified
                $actualPlan=Get-Content $verified -Raw | ConvertFrom-Json
                AssertAutomaticAdmission $state $actualPlan $config $length $root $watchStarted $baselineRequestIds ([datetime]::Parse($before.processStartUtc)) $feed
                $requestId=$state.requestId;$admittedPlanId=$state.planId
                $planHash=(Get-FileHash $verified).Hash
                @{requestId=$requestId;planId=$admittedPlanId;candidateSha256=$candidate[0].sha256;sourceRevision=$sourceReceipt.sourceRevision;actualPlanHash=$planHash} | ConvertTo-Json | Set-Content "$run\bound-automatic-admission.json"
                break
            }
        }
        # Previous host must remain exact until durable handoff. A shutdown between checks is re-read
        # against admission before calling it a readiness failure.
        try {
            $incumbent=Get-Process -Id $before.pid -ErrorAction Stop
            Check 'Original host identity until admission' ($incumbent.Path -eq $before.executable -and $incumbent.StartTime.ToUniversalTime() -eq [datetime]::Parse($before.processStartUtc).ToUniversalTime()) $incumbent.Id
            $claimNow=Get-Content "$root\state\service\host.json" -Raw | ConvertFrom-Json
            Check 'Original host claim until admission' ($claimNow.pid -eq $before.pid -and $claimNow.instanceId -eq $before.instanceId) $claimNow
        } catch {
            $identityError=$_
            if (Test-Path $statePath) {$race=Get-Content $statePath -Raw | ConvertFrom-Json;if ($race.requestId -and $baselineRequestIds -notcontains $race.requestId) {$index++;continue}}
            throw $identityError
        }
        # Machine feed cadence is30min; quiet eligibility refreshes only once at120s. Read-only
        # recheck primes the current exact feed without applying. The durable admission wins all races.
        if ([datetime]::UtcNow -ge $recheckDue) {
            $validatingOffer=$false
            try {
                $hostView=Invoke-RestMethod ($base+'/host/update?recheck') -Headers @{'x-pe-runtime-service'='host'} -TimeoutSec 45
                $validatingOffer=$true
                $hostView | ConvertTo-Json -Depth 25 | Set-Content "$run\host-view-$index.json"
                if ($hostView.plan.available) {
                    AssertCandidate $hostView.plan $config $length
                    Check 'Offered plan has previous installed root/feed' ($hostView.plan.installedRoot -eq $root -and $hostView.plan.feed -eq $feed) $hostView.plan
                } elseif ($hostView.plan) {Check 'Awaiting exact candidate publication' ($hostView.plan.current -eq $config.previousVersion -and !$hostView.plan.available) $hostView.plan}
            } catch {
                if ($validatingOffer) {throw}
                $_.Exception.ToString() | Set-Content "$run\recheck-error-$index.txt"
                if (Test-Path $statePath) {$race=Get-Content $statePath -Raw | ConvertFrom-Json;if ($race.requestId -and $baselineRequestIds -notcontains $race.requestId) {$index++;continue}}
                # Only a transport shutdown race is tolerated pending durable admission. A wrong
                # offered candidate/boundary check is a failure even if the service still responds.
                throw
            }
            $recheckDue=[datetime]::UtcNow.AddSeconds(30)
        }
        $index++;Start-Sleep -Seconds 1
    } while([datetime]::UtcNow -lt $deadline)
    Check 'Automatic admission observed' ([bool]$planHash) $requestId
    return [pscustomobject]@{requestId=$requestId;planId=$admittedPlanId;planHash=$planHash;directory=$planDirectory}
}
function Wait-GateUpdate($binding) {
    $requestId=$binding.requestId; $planId=$binding.planId
    Assert-GateAttempt $requestId $planId
    if (!(Test-GateLegacyUpdater $config)) {
        $path=Join-Path $binding.directory ($requestId+'.progress.json')
        $deadline=[datetime]::UtcNow.AddMinutes(10)
        do {
            NoRevit
            $record=Read-GateRecord $path
            if ($record) {
                if ($record.state -cne 'running') {
                    $archive=Join-Path $run ('updates/'+$requestId+'.progress.json')
                    Copy-Item -LiteralPath $path -Destination $archive
                    $terminal=Read-GateRecord $archive
                    if (Test-Path -LiteralPath "$path.msi.log") { Copy-Item -LiteralPath "$path.msi.log" -Destination "$archive.msi.log" }
                    Assert-GateProgress $terminal $binding $before
                    Check 'Installer log for actual attempt' ((Get-Item -LiteralPath "$archive.msi.log").Length -gt 0) $archive
                    return $terminal
                }
                Assert-GateProgressIdentity $record $binding
            }
            Start-Sleep -Seconds 2
        } while ([datetime]::UtcNow -lt $deadline)
        throw 'Update progress did not settle in ten minutes; no retry'
    }
    $deadline=[datetime]::UtcNow.AddMinutes(10);$stub=$null
    $directory=Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\sessions\receipts\_update'
    do {
        NoRevit
        if (!$stub) {
            $started=Read-GateUpdateStart $directory $RequestId $PlanId
            if ($started.body.stub) {
                $stub=$started.body.stub
                $stub|ConvertTo-Json|Set-Content "$run\update-stub.json"
            } elseif ($started -and [IO.File]::Exists(($started.body.receiptPath -replace '\.started\.json$','.terminal.json'))) {
                Save-GateUpdateReceipt $directory $RequestId "$run\raw-receipt"
                Invoke-GateSdk $cli @('--installed','op','result',$RequestId) 'update-result-without-handoff'|Out-Null
                throw 'Update ended before installer handoff'
            }
        }
        # The stub seals done before it exits. Until then the installer owns the journal and MSI log.
        if ($stub -and !(Test-GateProcessAlive $stub)) {
            Save-GateUpdateReceipt $directory $RequestId "$run\raw-receipt"
            if (!(Test-Path $cli)) {throw 'Updater exited without installed CLI'}
            $poll=Invoke-GateSdk $cli @('--installed','op','result',$RequestId) 'update-result'
            Check 'Exact installed SDK successful terminal request and plan' (Test-GateUpdateResult $poll $RequestId $PlanId) $poll.result
            return $poll.result.response.result
        }
        Start-Sleep -Seconds 2
    } while([datetime]::UtcNow -lt $deadline)
    # No stub means no installer started, so the installed SDK can say why without contention.
    if (!$stub -and (Test-Path $cli)) {Invoke-GateSdk $cli @('--installed','op','result',$RequestId) 'update-result-without-handoff'|Out-Null}
    throw 'Actual update stub did not exit in ten minutes; no retry'
}
