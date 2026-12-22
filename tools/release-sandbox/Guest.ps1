param([string]$InputDirectory='C:\GateInput',[string]$Output='C:\GateEvidence')
$inputRoot=$InputDirectory
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
if ($env:USERNAME -ne 'WDAGUtilityAccount' -or ($inputRoot -ne 'C:\GateInput' -and $inputRoot -notlike 'C:\GateEvidence\*') -or ($Output -ne 'C:\GateEvidence' -and $Output -notlike 'C:\GateEvidence\*')) {throw 'Owned mapped guest required'}
$run=$Output;if(Test-Path "$run\result.json"){throw 'Fresh output required'}
$run=$Output;New-Item -ItemType Directory $run -Force | Out-Null;Start-Transcript "$run\transcript.txt" | Out-Null
. "$inputRoot\Boundary.ps1"
. "$inputRoot\Evidence.ps1"
. "$inputRoot\AutomaticBoundary.ps1"
. "$inputRoot\Automatic.ps1"
. "$inputRoot\UpdateReceipt.ps1"
. "$inputRoot\StagedUpdate.ps1"
. "$inputRoot\CompareSdkClosure.ps1"
. "$inputRoot\InstalledClosure.ps1"
. "$inputRoot\VcRuntime.ps1"
$hookStarted=$false
function Check($name,[bool]$passed,$detail) {@{name=$name;passed=$passed;detail=$detail;atUtc=[datetime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 20 -Compress | Add-GateLine "$run\checks.jsonl";if (!$passed){throw $name}}
function NoRevit {Check 'No Revit' (@(Get-Process Revit -ErrorAction SilentlyContinue).Count -eq 0) ''}
function Observe($name) {$deadline=[datetime]::UtcNow.AddSeconds(90);do {try {& "$inputRoot\Observe.ps1" -InstallRoot $root -Output "$run\$name.json";return (Get-Content "$run\$name.json" -Raw | ConvertFrom-Json)} catch {$lastError=$_.Exception.Message};Start-Sleep -Seconds 1} while([datetime]::UtcNow -lt $deadline);throw "Observer readiness timeout: $lastError"}
function Show-InstalledTray($name) {
    $shell = New-Object -ComObject WScript.Shell
    $target = Join-Path $root 'bin\host\Pe.Host.exe'
    foreach ($folder in 'DesktopDirectory','Programs') {
        $links = @(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath($folder)) -Recurse -File -Filter 'Pe.Tools Tray.lnk')
        Check "One installed $folder Tray shortcut" ($links.Count -eq 1) @($links.FullName)
        $shortcut = $shell.CreateShortcut($links[0].FullName)
        Check "$folder shortcut targets installed --show-tray" ($shortcut.TargetPath -eq $target -and $shortcut.Arguments -eq '--show-tray') @{path=$links[0].FullName;target=$shortcut.TargetPath;arguments=$shortcut.Arguments}
    }
    $process = Start-Process $shortcut.TargetPath -ArgumentList $shortcut.Arguments -PassThru -WindowStyle Hidden
    $handle = $process.Handle
    if (!$process.WaitForExit(65000)) { throw 'Installed --show-tray did not exit' }
    Check 'Installed --show-tray exits successfully' ($process.ExitCode -eq 0) $process.ExitCode
    $windows = @([PeConsoleObserver]::ReadDisplayedWindows('Pe.Tools'))
    $observed = Observe $name
    $matching = @($windows | Where-Object Pid -eq $observed.tray[0].Pid)
    if (!$matching.Count) { $matching = @([PeConsoleObserver]::ReadDisplayedWindows('Pe.Tools') | Where-Object Pid -eq $observed.tray[0].Pid) }
    Check 'Installed Tray shows its Pe.Tools window' ($matching.Count -eq 1) $matching
    return $observed
}
function Install($file,$arguments,$name) {
    $process=Start-Process $file -ArgumentList $arguments -PassThru -WindowStyle Hidden;$handle=$process.Handle
    if(!$process.WaitForExit(600000)){throw "$name timed out; no retry"}
    Check $name ($process.ExitCode -in 0,3010) $process.ExitCode
}
function Read-GateProfile($Stage) {
    $profile = @{
        userPath = [Environment]::GetEnvironmentVariable('Path','User')
        autostart = [Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run','Pe.Tools',$null)
        sentinels = @(foreach ($path in $sentinels) { Get-FileHash -LiteralPath $path | Select-Object Path,Hash })
    }
    $profile | ConvertTo-Json -Depth 4 | Set-Content "$run\$Stage-profile.json" -Encoding UTF8
    return $profile
}
function Copy-GateMsi($SourceMsi,$Hash) {
    $localMsi=Join-Path $env:TEMP ([IO.Path]::GetFileName($SourceMsi))
    Copy-Item -LiteralPath $SourceMsi -Destination $localMsi -Force
    Check 'Local MSI digest' ((Get-FileHash -LiteralPath $localMsi).Hash -eq $Hash) $Hash
    return $localMsi
}
function Install-LocalMsi($localMsi,$LogName,$CheckName) {
    $localLog=Join-Path $env:TEMP $LogName
    try {
        Install msiexec.exe ('/i "'+$localMsi+'" /qn /norestart /l*v "'+$localLog+'"') $CheckName
    } finally {
        if (Test-Path -LiteralPath $localLog) { Copy-Item -LiteralPath $localLog -Destination (Join-Path $run $LogName) -Force }
    }
}
try {
    $config=Get-Content "$inputRoot\gate.json" -Raw | ConvertFrom-Json;Copy-Item "$inputRoot\source-spec.json" "$run\source-spec.json";Copy-Item "$inputRoot\gate.json" "$run\gate.json"
    Check 'Increasing releases' ((Get-GateProductVersion $config.previousVersion) -lt (Get-GateProductVersion $config.candidateVersion)) $config.candidateVersion
    foreach ($script in $config.scripts) {Check ('Script '+$script.name) ((Get-FileHash (Join-Path $inputRoot $script.name)).Hash -eq $script.sha256) $script.sha256}
    foreach ($file in $config.files) {Check ('Input '+$file.name) ((Get-FileHash (Join-Path $inputRoot $file.name)).Hash -eq $file.sha256) $file.sha256}
    $root=Join-Path $env:LOCALAPPDATA 'Positive Energy\Pe.Tools';$manifest=Join-Path $root 'product.payloads.json';$cli=Join-Path $root 'shims\pe-revit.exe'
    NoRevit;Add-Type -Path "$inputRoot\Windows.cs";[PeConsoleObserver]::StartEvents();$hookStarted=$true
    $controlPid=[PeConsoleObserver]::PulseControl();Start-Sleep -Milliseconds 500;$control=@([PeConsoleObserver]::DrainEvents());$control | ConvertTo-Json -Depth 20 | Set-Content "$run\observer-control.json"
    Check 'Native observer calibrated' (@($control | Where-Object {$_.Window.Displayed -and ($_.Window.ControlSentinel -or @($_.Ancestry | Where-Object Pid -eq $controlPid).Count)}).Count -gt 0 -and [PeConsoleObserver]::DroppedEvents() -eq 0) $controlPid
    $retainedInputs=@($config.files|Where-Object role -eq 'previousIdentity')
    $preambleFile=Join-Path $run 'preamble.json'
    $preamble=if(Test-Path -LiteralPath $preambleFile){Get-Content -LiteralPath $preambleFile -Raw | ConvertFrom-Json}else{$null}
    if($preamble -and $preamble.vcRuntimeSha256 -eq $GateVcRuntimeSha256 -and $preamble.vcExit -in 0,3010) {
        Check 'Mandatory VC++ x64 runtime (preamble)' $true $preamble
    } else {
        Install-GateVcRuntime $inputRoot $run
    }
    $gateMode=if($config.PSObject.Properties.Name -contains 'mode' -and $config.mode){[string]$config.mode}else{'auto-update'}
    $addins=Join-Path ((New-Object -ComObject WScript.Shell).SpecialFolders.Item('AppData')) 'Autodesk\Revit\Addins'
    if ($retainedInputs.Count) {
        Check 'Staged update uses a fresh guest' ($gateMode -ne 'staged-update') $gateMode
        Check 'Retained identity requires an upgrade' ($gateMode -ne 'clean-install') $gateMode
        $retainedPayload=Get-GatePayload $root $addins
    }
    $images=@{}; $local=@{}
    foreach ($release in 'previous','candidate') {
        $msi=@($config.files | Where-Object role -eq ($release+'Msi'))
        $source=@($config.files | Where-Object role -eq ($release+'Receipt'))
        Check "One final $release MSI and receipt" ($msi.Count -eq 1 -and $source.Count -eq 1) ''
        $receiptPath=Join-Path $inputRoot $source[0].name
        Copy-Item -LiteralPath $receiptPath -Destination "$run\$release-installer.json"
        $receipt=Read-GateReceipt $config $release $msi[0] $receiptPath
        Check "Original exact final $release receipt" $true $receipt
        if ($release -eq 'candidate') { $candidate=$msi; $sourceReceipt=$receipt }
        elseif ($gateMode -eq 'clean-install') { continue }
        $local[$release]=Copy-GateMsi (Join-Path $inputRoot $msi[0].name) $msi[0].sha256
        $images[$release]=Expand-GateMsi $release $local[$release] $receipt
    }
    if ($retainedInputs.Count) {
        Compare-GatePayload $retainedPayload (Get-GatePayload $root $addins) "$run\retained-after-extraction.json"
    } else {
        Check 'Empty payload roots after administrative extraction' (!(Get-GatePayload $root $addins).Count -and !(Get-Process Pe.Host -ErrorAction SilentlyContinue)) $root
    }
    $sentinels=foreach ($dir in 'state','logs','cache') {
        New-Item -ItemType Directory -Path "$root\$dir" -Force | Out-Null
        $path=Join-Path "$root\$dir" ('gate-'+[guid]::NewGuid().ToString('N'))
        [guid]::NewGuid().ToString() | Set-Content -LiteralPath $path
        $path
    }
    $baseline=Read-GateProfile 'before'
    if($gateMode -eq 'clean-install') {
        Install-LocalMsi $local.candidate 'candidate-install.log' 'Candidate clean install'
        $mode='clean-install'
    } else {
        if(!$retainedInputs.Count) {
            Install-LocalMsi $local.previous 'previous-install.log' 'Previous release direct admission'
        }
        ConvertTo-Json -InputObject @([PeConsoleObserver]::DrainEvents()) -Depth 20|Set-Content "$run\admission-window-events.json"
        Check 'Admission zero dropped events' ([PeConsoleObserver]::DroppedEvents() -eq 0) ''
        $installed=Get-Content $manifest -Raw|ConvertFrom-Json
        Check 'Authentic previous installed version' ($installed.version -ceq $config.previousVersion) $installed.version
        Copy-Item $manifest "$run\previous-manifest.json";Assert-GateInstalledClosure 'previous'
        if(!$retainedInputs.Count -and !(Get-Process Pe.Host -ErrorAction SilentlyContinue)) {Start-Process (Join-Path $root 'bin\host\Pe.Host.exe') -ArgumentList '--open' -WindowStyle Hidden|Out-Null}
        $before=Observe 'before'
        Check 'Previous responsive installed identity' ($before.version -ceq $config.previousVersion) $before
        if($retainedInputs.Count) {$retained=Get-Content (Join-Path $inputRoot $retainedInputs[0].name) -Raw|ConvertFrom-Json;Check 'Exact retained previous incarnation' ($before.pid -eq $retained.pid -and $before.processStartUtc -eq $retained.processStartUtc -and $before.instanceId -eq $retained.instanceId) $retained}
        if($gateMode -eq 'direct-upgrade') {
            Install-LocalMsi $local.candidate 'candidate-install.log' 'Candidate direct MSI upgrade'
            $mode='direct-upgrade'
        } else {
            if ($gateMode -eq 'staged-update') {
                $attempt=Invoke-GateStagedUpdate
                $binding=$attempt.binding;$terminal=$attempt.terminal;$mode='previous-host-staged-update'
            } else {
                $binding=Wait-GateAutomaticAdmission;$mode='previous-host-automatic-update'
                $terminal=Wait-GateUpdate $binding
            }
            $requestId=$binding.requestId;$admittedPlanId=$binding.planId
            $work=Join-Path $env:TEMP ('Pe.Revit.Sdk\update\'+$requestId);Copy-Item $work "$run\sdk-work" -Recurse
            if (Test-GateLegacyUpdater $config) {
                $terminal | ConvertTo-Json -Depth 25 | Set-Content "$run\terminal-receipt.json"
                $stub=Get-Content "$run\sdk-work\update.ps1" -Raw
                $waitLine=[regex]::Match($stub,'(?m)^\$waitPids = @\(([^)]*)\)').Groups[1].Value
                $waitIds=@($waitLine.Split(',') | ForEach-Object {$_.Trim()})
                if($before){Check 'Automatic stub waits original host PID' ($waitIds -contains [string]$before.pid) $waitIds}
            }
            $consumed=@(Get-ChildItem "$run\sdk-work" -Recurse -Filter '*.msi');Check 'One exact consumed final candidate MSI' ($consumed.Count -eq 1 -and (Get-FileHash $consumed[0].FullName).Hash -eq $candidate[0].sha256) $candidate[0].sha256
        }
    }
    Assert-GateInstalledClosure
    $profile=Read-GateProfile 'after'
    Check 'State, logs and cache sentinels preserved' ($profile.sentinels.Count -eq 3 -and !(Compare-Object $baseline.sentinels $profile.sentinels -Property Path,Hash)) $profile.sentinels
    $paths=@(([string]$profile.userPath).Split(';') | Where-Object { $_.Trim().Trim('"').TrimEnd('\') -eq "$root\shims" })
    Check 'One installed shims entry in user PATH' ($paths.Count -eq 1) $profile.userPath
    Check 'HKCU Run starts installed host' ($profile.autostart -eq ('"'+$root+'\bin\host\Pe.Host.exe"')) $profile.autostart
    $after=Observe 'after';Check 'Responsive successor incarnation' ($after.version -ceq $config.candidateVersion -and (!$before -or $after.instanceId -ne $before.instanceId)) $after
    & "$inputRoot\ReadInstalledMcp.ps1" -InstallRoot $root -Output "$run\installed-mcp"
    Copy-Item $manifest "$run\candidate-manifest.json"
    # Observe helper already binds the actual claimed port/PID/tray. Read current claim for canonical status.
    $claimAfter=Get-Content "$root\state\service\host.json" -Raw | ConvertFrom-Json
    $status=Invoke-RestMethod ('http://127.0.0.1:'+$claimAfter.port+'/host/status') -Headers @{'x-pe-runtime-service'='host';'X-Pe-Service-Token'=$claimAfter.token} -TimeoutSec 10
    $status | ConvertTo-Json -Depth 20 | Set-Content "$run\successor-status.json"
    Check 'Successor canonical installed owner' ($status.installedRoot -eq $root -and $status.serviceName -eq 'host' -and $status.sourceRoot -eq $null -and $status.processId -eq $after.pid) $status
    if ($mode -in 'previous-host-automatic-update','previous-host-staged-update' -and !(Test-GateLegacyUpdater $config)) {
        $successor=$terminal.timings.successor
        Check 'Authenticated successor matches update attempt' ($successor.pid -eq $status.processId -and $successor.instanceId -ceq $after.instanceId -and
            $claimAfter.pid -eq $after.pid -and $claimAfter.instanceId -ceq $after.instanceId -and
            ([datetime]$successor.processStartUtc).ToUniversalTime() -eq ([datetime]$claimAfter.processStartUtc).ToUniversalTime()) $successor
    }
    $second=Start-Process (Join-Path $root 'bin\host\Pe.Host.exe') -ArgumentList '--open' -WindowStyle Hidden -PassThru
    $secondHandle=$second.Handle
    if(!$second.WaitForExit(60000)){throw 'Second --open did not exit; no retry'}
    Check 'Second open exits successfully' ($second.ExitCode -eq 0) $second.ExitCode
    $reused=Observe 'second-open'
    Check 'Second open reuses exact successor identity and tray' ($reused.pid -eq $after.pid -and $reused.processStartUtc -eq $after.processStartUtc -and $reused.instanceId -eq $after.instanceId -and (($reused.tray|ConvertTo-Json -Compress) -eq ($after.tray|ConvertTo-Json -Compress))) $reused
    $shown=Show-InstalledTray 'show-tray'
    Check 'Show Tray reuses exact successor identity and tray' ($shown.pid -eq $after.pid -and $shown.processStartUtc -eq $after.processStartUtc -and $shown.instanceId -eq $after.instanceId -and (($shown.tray|ConvertTo-Json -Compress) -eq ($after.tray|ConvertTo-Json -Compress))) $shown
    $quietSeconds=if($config.PSObject.Properties.Name -contains 'quietSeconds' -and $null -ne $config.quietSeconds){[int]$config.quietSeconds}else{120}
    $quietStarted=[datetime]::UtcNow
    $quietDeadline=$quietStarted.AddSeconds($quietSeconds)
    while([datetime]::UtcNow -lt $quietDeadline) {NoRevit;$quiet=Observe ('quiet-'+[datetime]::UtcNow.ToString('HHmmss'));Check 'Successor identity stable' ($quiet.pid -eq $after.pid -and $quiet.instanceId -eq $after.instanceId) $quiet.pid;Start-Sleep -Seconds 5}
    @{startedUtc=$quietStarted.ToString('o');completedUtc=[datetime]::UtcNow.ToString('o');seconds=([datetime]::UtcNow-$quietStarted).TotalSeconds;targetSeconds=$quietSeconds}|ConvertTo-Json|Set-Content "$run\quiet-interval.json"
    $events=@([PeConsoleObserver]::DrainEvents());ConvertTo-Json -InputObject $events -Depth 25 | Set-Content "$run\window-events.json"
    Check 'Zero dropped events' ([PeConsoleObserver]::DroppedEvents() -eq 0) ''
    Assert-GateConsoleEvents $events $root
    & "$inputRoot\CaptureDesktop.ps1" -Output "$run\desktop-physical.png"
    $provenModes=@('previous-host-automatic-update','previous-host-staged-update','direct-upgrade','clean-install')
    $successResult=@{state=$(if($mode -in $provenModes){'PROVEN'}else{'UNPROVEN'});lane='installed-sandbox';mode=$mode;previous=$config.previousVersion;candidate=$config.candidateVersion;requestId=$requestId;planId=$admittedPlanId;ui='Physical full desktop captured; human image inspection separately required';directAdmission='Separate from automatic update'}
} catch {$_.Exception.ToString() | Set-Content "$run\failure.txt";@{state='UNPROVEN';reason=$_.Exception.Message} | ConvertTo-Json | Set-Content "$run\result.json"} finally {
    Complete-GateEvidence $run {
        try {
            if ($hookStarted) {
                try {
                    $remaining=@([PeConsoleObserver]::DrainEvents())
                    ConvertTo-Json -InputObject $remaining -Depth 25 | Set-Content "$run\remaining-events.json"
                    @{droppedEvents=[PeConsoleObserver]::DroppedEvents()} | ConvertTo-Json | Set-Content "$run\observer-final.json"
                    Check 'Final zero dropped events' ([PeConsoleObserver]::DroppedEvents() -eq 0) ''
                    Assert-GateConsoleEvents $remaining $root
                } finally {[PeConsoleObserver]::StopEvents()}
            }
        } finally {Stop-Transcript | Out-Null}
    } $successResult
}
