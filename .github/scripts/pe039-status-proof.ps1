$ErrorActionPreference = 'Stop'
$pin = '06bbb6c1c1ed00d305c3b056cd7621671f9bd058'
$msiHash = '4a41cc3c807db1960dccaf9b6247484c27da0f60d91535e5c1635d7a0b2ba4b9'
$expectedSdk = '0.1.0-beta.236+5284f48f524bf13a68e8f13c5e29e3fb9e5ab2f3'
$productCode = '{B418CD4B-BC7A-4F41-86B8-13E70F77731D}'
if ((git rev-parse 'HEAD^').Trim() -ne $pin) { throw 'Wrong diagnostic source snapshot.' }
$stage = Join-Path $env:RUNNER_TEMP 'pe39-exact-installer'
gh run download 47464843280 -R positive-energy-labs/Pe.Tools --name "unsigned-windows-installer-$pin" --dir $stage
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-Item Env:\GH_TOKEN -ErrorAction SilentlyContinue
$msi = Join-Path $stage 'Pe.Tools-0.7.39.msi'
if ((Get-FileHash -LiteralPath $msi).Hash -ne $msiHash) { throw 'The .39 MSI digest differs.' }
$root = Join-Path $env:LOCALAPPDATA 'Positive Energy\Pe.Tools'
if (Test-Path -LiteralPath $root) { throw 'The disposable Windows profile already contains Pe.Tools.' }
$msiLog = Join-Path $env:PE_OFFLOAD_DIR 'native-install.log'
$msiProcess = Start-Process -FilePath msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart /L*v `"$msiLog`"" -WindowStyle Hidden -PassThru
$null = $msiProcess.Handle
if (!$msiProcess.WaitForExit(900000)) { throw 'The isolated MSI did not finish.' }
if ($msiProcess.ExitCode -ne 0) { throw "MSI exited $($msiProcess.ExitCode)." }
$info = @{}
foreach ($hive in @('CurrentUser','LocalMachine')) {
  foreach ($view in @('Registry64','Registry32')) {
    $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::$hive,[Microsoft.Win32.RegistryView]::$view)
    $reg = $registry.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$productCode")
    if ($reg) { $info["$hive/$view"] = $reg.GetValue('DisplayVersion'); $reg.Dispose() }
    $registry.Dispose()
  }
}
$comVersion = $null
try {
  $msiInstaller = New-Object -ComObject WindowsInstaller.Installer
  $comVersion = $msiInstaller.GetType().InvokeMember('ProductInfo',[System.Reflection.BindingFlags]::GetProperty,$null,$msiInstaller,@($productCode,'VersionString'))
} catch {}
$knownVersions = @($info.Values) + @($comVersion) | Where-Object { $_ } | Select-Object -Unique
if (@($knownVersions | Where-Object { $_ -ne '0.7.39' }).Count) { throw 'Installed product registration disagrees with candidate.' }
if ($knownVersions.Count -eq 0) { throw 'Successor Windows Installer registration is missing.' }
$registration = @{ productVersionReported = @($knownVersions); registryViews=$info; installerVersion=$comVersion }
$startupRecord = Join-Path $root 'state\service\host.install-start.json'
if (Test-Path -LiteralPath $startupRecord) {
  $registration.startup = Get-Content -LiteralPath $startupRecord -Raw | ConvertFrom-Json |
      Select-Object observedAtUtc,launcher,outcome,pid,redirectionTrust
}
$registration | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $env:PE_OFFLOAD_DIR 'product-registration.json')
$sdk = & "$root\shims\pe-revit.exe" --installed version --json | Out-String | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $sdk.binary.informationalVersion -ne $expectedSdk) { throw 'Installed SDK identity differs.' }
$source = Get-Content -LiteralPath "$root\bin\host\src-manifest.json" -Raw
if (!$source.Contains($pin)) { throw 'Installed source manifest differs.' }
$files = @{
  'shims/Pe.Revit.Cli.dll' = 'f51c6702ff3daf948b6952fa37890c674e5cb77ff626e8c4b15b84d6df71a915'
  'bin/host/Pe.Host.exe' = '2b4194152cbfe0151356d7fc61e9e5c64143ce0c70084dfd847be40deb39c730'
  'bin/host/tray/Pe.Host.Tray.exe' = '3c76a16002c7f90ae2778f0a22d71930fa33efc34d92ad48edbacf786ce6c14e'
  'bin/pea/pea.exe' = '2c07b2cc17a58f09a779af505371d5277cfa5a0cebcc085c8c470039f669a4dc'
}
foreach ($name in $files.Keys) {
    if ((Get-FileHash (Join-Path $root $name)).Hash -ne $files[$name]) { throw "Installed payload mismatch: $name" }
}
$exe = Join-Path $root 'bin\host\Pe.Host.exe'
$claimPath = Join-Path $root 'state\service\host.json'

$sdkExe = Join-Path $root 'shims\pe-revit.exe'
foreach ($year in @('2025','2026')) {
  $path = Join-Path $env:PE_OFFLOAD_DIR "installed-bootstrap-$year.json"
  & $sdkExe --installed bootstrap verify --year $year --json > $path
  if ($LASTEXITCODE -ne 0) { throw "As-shipped Revit $year bootstrap verification refused." }
  $receipt = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
  $checks = @($receipt.result.checks | Where-Object id -eq 'bootstrap')
  if ($checks.Count -ne 1 -or !$checks[0].ok -or $checks[0].year -ne [int]$year -or $receipt.binary.origin -ne 'installed-global' -or $receipt.binary.informationalVersion -ne $expectedSdk) {
    throw "Unexpected Revit $year bootstrap evidence."
  }
}
$planPath = Join-Path $env:PE_OFFLOAD_DIR 'installed-revit-2026-plan.json'
& $sdkExe --installed session start --year 2026 --id pe-release-039-proof --expect-session absent --background --plan --json > $planPath
if ($LASTEXITCODE -ne 0) { throw 'As-shipped installed Revit 2026 startup plan refused.' }
$plan = Get-Content -LiteralPath $planPath -Raw | ConvertFrom-Json
if ($plan.binary.informationalVersion -ne $expectedSdk -or $plan.command.commandRule -ne 'installed-executable') {
  throw 'Unexpected installed startup plan provenance.'
}

$deadline = [DateTime]::UtcNow.AddMinutes(3)
$lastError = $null
$healthPid = $null
$servicePid = $null
do {
   try {
     $claim = Get-Content -LiteralPath $claimPath -Raw | ConvertFrom-Json
     $servicePid = [int]$claim.pid
     $port = [int]$claim.port
     if ($port -lt 1 -or $port -gt 65535) { throw 'Claim port outside range.' }
     $process = Get-Process -Id $servicePid -ErrorAction Stop
     $drift = [math]::Abs(($process.StartTime.ToUniversalTime() - [datetime]::Parse($claim.processStartUtc).ToUniversalTime()).TotalMilliseconds)
     if ($claim.lane -ne 'installed' -or $claim.version -ne '0.7.39') { throw 'Installed claim version or runtime differs.' }
     if ($claim.executablePath -ne $exe) { throw 'Installed service claim does not name the Host executable.' }
     $nativePath = $process.Path
     if (!$nativePath) { $nativePath = (Get-CimInstance Win32_Process -Filter "ProcessId=$servicePid").ExecutablePath }
     if ($nativePath -ne $exe) { throw 'Live host PID does not resolve to the installed Host executable.' }
     if ($drift -gt 2000) { throw "Installed service start differs from Windows process creation by ${drift}ms." }
     $manifest = Get-Content -LiteralPath (Join-Path $root 'product.payloads.json') -Raw | ConvertFrom-Json
     $hostPayload = $manifest.payloads | Where-Object { $_.name -eq 'host' }
     $healthPath = $hostPayload.service.health
     if ($healthPath -notmatch '^/[a-zA-Z0-9/._-]+$') { throw 'Unexpected health path.' }
     $health = Invoke-RestMethod "http://127.0.0.1:$port$healthPath" -TimeoutSec 5
     if ($health.processId -ne $servicePid) { throw 'Health response disagrees with claim.' }
     $healthPid = $health.processId
     $lastError = $null
   } catch { $lastError = $_.Exception.GetType().Name + ': ' + $_.Exception.Message; Start-Sleep -Seconds 3 }
} until ($healthPid -or [DateTime]::UtcNow -ge $deadline)
$runningHosts = @(Get-Process -Name Pe.Host -ErrorAction SilentlyContinue | Where-Object Path -eq $exe | Select-Object Id,CPU,StartTime)
$trays = @(Get-CimInstance Win32_Process -Filter "Name='Pe.Host.Tray.exe'" | Where-Object ParentProcessId -eq $servicePid | Select-Object ProcessId,ParentProcessId)
$result = @{ source=$pin; msiSha256=$msiHash; productCode=$productCode; sdk=$expectedSdk; installerExit=$msiProcess.ExitCode; installedPayloads=$files; productRegistration=$registration;
             hostResponsive=[bool]$healthPid; serviceClaimPresent=(Test-Path -LiteralPath $claimPath); hostPid=$healthPid; lastError=$lastError;
             observedHosts=$runningHosts; trayProcesses=$trays; scope='Disposable Blacksmith Windows exact MSI, independent process and HTTP verification' }
$result | ConvertTo-Json -Depth 8 | Tee-Object -FilePath (Join-Path $env:PE_OFFLOAD_DIR 'installed-host-proof.json')
if (!$healthPid -or !$trays.Count) { throw 'The normal MSI-installed Host and tray were not verified.' }

# This isolated Blacksmith profile only. Seed the historical shape after Windows Installer
# and health verification so the check measures the packaged reader, without a second installer.
function Assert-PreviousReceipt([string]$fixtureRequest,[string]$fixturePlan,[bool]$restorePlanned) {
$caseName = if ($restorePlanned) { 'unconfirmed-restoration' } else { 'no-restoration-required' }
$expectedStatus = if ($restorePlanned) { 'warning' } else { 'ok' }
$expectedRestoration = if ($restorePlanned) { 'incomplete' } else { 'none' }
$originPid = 2147430011
$stubPid = 2147430012
if (Get-Process -Id $originPid,$stubPid -ErrorAction SilentlyContinue) {
    throw 'Synthetic receipt process identity is live.'
}
$publisherStart = [DateTimeOffset]::Parse('2026-10-01T05:00:00.0000000Z')
$started = $publisherStart.UtcDateTime.ToString('o')
$seen = $publisherStart.UtcDateTime.AddSeconds(5).ToString('o')
$incarnation = '{0}-{1}' -f $originPid,$publisherStart.UtcDateTime.Ticks
$receiptRoot = Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\sessions\receipts\_update'
if ($env:PE_SESSION_FILES_ROOT -or $env:PE_SESSION_REGISTRY_ROOT) { throw 'Unexpected SDK redirect.' }
if (!(Test-Path -LiteralPath $receiptRoot)) {
    New-Item -ItemType Directory -Path $receiptRoot | Out-Null
}
$expectedExisting = @(Get-ChildItem -LiteralPath $receiptRoot -File | Select-Object -ExpandProperty Name).Count
$stem = "$fixtureRequest.$incarnation"
$base = Join-Path $receiptRoot $stem
$receiptPath = "$base.started.json"
$raw = @{}
function FixtureLeg([string]$Name,[string]$Status,$Detail,$Exit) {
    [ordered]@{ name=$Name; status=$Status; observedAtUtc=$seen; detail=$Detail; exitCode=$Exit }
}
function JsonFile([string]$Path,$Value) {
    $encoded = ConvertTo-Json -InputObject $Value -Depth 20 -Compress
    [IO.File]::WriteAllText($Path,$encoded,[Text.UTF8Encoding]::new($false))
}
$body = [ordered]@{
    state='running'; requestId=$fixtureRequest; planId=$fixturePlan;
    receiptPath=$receiptPath; stub=@{pid=$stubPid;processStartUtc=$started};
    legs=@((FixtureLeg 'download' 'ok' $null $null),(FixtureLeg 'handoff' 'ok' ("stub pid $stubPid") $null));
    reopen=@(); restartYears=@()
}
if ($restorePlanned) {
    $body.reopen=@('C:/PeProof/Copied model.rvt')
    $body.restartYears=@(2026)
}
$raw[$receiptPath] = @{
    requestId=$fixtureRequest; key='update.apply'; pid=$originPid; processStartUtc=$started;
    verdict='started'; responsePath=$null; startedUtc=$started; completedUtc=$null; body=$body
}
$raw["$base.terminal.json"] = @{
    requestId=$fixtureRequest; key='update.apply'; pid=$originPid; processStartUtc=$started;
    verdict='ok'; responsePath="$stem.response.json"; startedUtc=$started; completedUtc=$seen
}
$raw["$base.response.json"] = @{
    requestId=$fixtureRequest; key='update.apply'; verdict='started'; result=$body; code=$null; detail=$null
}
$legPath = "$receiptPath.legs.jsonl"
$lines = @(
    (FixtureLeg 'install' 'ok' $null 0),
    (FixtureLeg 'successor' 'ok' $null $null),
    (FixtureLeg 'done' 'ok' $null $null)
) | ForEach-Object { ConvertTo-Json -InputObject $_ -Depth 12 -Compress }
foreach ($path in $raw.Keys) {
    if (Test-Path -LiteralPath $path) { throw 'Synthetic fixture name already exists.' }
    JsonFile $path $raw[$path]
}
if (Test-Path -LiteralPath $legPath) { throw 'Synthetic journal name already exists.' }
[IO.File]::WriteAllText($legPath,($lines -join [char]10)+[char]10,[Text.UTF8Encoding]::new($false))
$rawHashes = @{}
foreach ($path in @($raw.Keys) + @($legPath)) {
    $rawHashes[$path]=(Get-FileHash -LiteralPath $path).Hash
}
$statePath = Join-Path $root 'state\host-update.json'
if (Test-Path -LiteralPath $statePath) {
    $last = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    if (!$restorePlanned -or $last.requestId -ne '1556d9d5-d839-493e-9a61-67152902cf38') {
        throw 'Real update state exists in the isolated proof profile.'
    }
}
$legacyBody = $body
$legacyBody.outcome = @{installation='unknown';restoration='none';successor='unknown'}
JsonFile $statePath @{
    requestId=$fixtureRequest; planId=$fixturePlan; admittedAtUtc=$started; receiptObservedAtUtc=$seen;
    receipt=$legacyBody; receiptError=$null; candidate='0.7.38'; automatic=$true; discardedAtUtc=$null
}
$fileDigest = (Get-FileHash -LiteralPath $statePath).Hash
$receiptResponse = & $sdkExe --installed op result $fixtureRequest --json
$sdkResultExit = $LASTEXITCODE
$cliReceipt = $receiptResponse | Out-String | ConvertFrom-Json
if ($sdkResultExit -ne 0 -or $cliReceipt.result.state -ne 'ok' -or
    $cliReceipt.result.response.result.requestId -ne $fixtureRequest -or
    $cliReceipt.result.response.result.planId -ne $fixturePlan -or
    $cliReceipt.result.response.result.outcome.restoration -ne $expectedRestoration -or
    $cliReceipt.binary.informationalVersion -ne $expectedSdk) {
    JsonFile (Join-Path $env:PE_OFFLOAD_DIR "sdk-op-result-$caseName.json") $cliReceipt
    throw 'Packaged SDK did not read the exact predecessor receipt.'
}
$baseUrl = "http://127.0.0.1:$port"
$header = @{'x-pe-runtime-service'='host'}
$update = Invoke-RestMethod ($baseUrl+'/host/update?recheck') -Headers $header -TimeoutSec 55
$persisted = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
$healthAfter = Invoke-RestMethod ($baseUrl+'/host/status') -TimeoutSec 5
$journalUnchanged = @($rawHashes.Keys | Where-Object { $rawHashes[$_] -ne (Get-FileHash -LiteralPath $_).Hash }).Count -eq 0
$receiptsAfter = @(Get-ChildItem -LiteralPath $receiptRoot -File | Select-Object -ExpandProperty Name)
$details = @{
    scope='Actual installed Host HTTP and SDK readback from synthetic 0.7.37 receipt files on a disposable Windows profile';
    requestId=$fixtureRequest; planId=$fixturePlan; sdkExit=$sdkResultExit; sdkState=$cliReceipt.result.state;
    expectedRestoration=$expectedRestoration; sdkRestoration=$cliReceipt.result.response.result.outcome.restoration;
    update=$update; canonicalAdmission=$persisted; journalUnchanged=$journalUnchanged;
    receiptFiles=$receiptsAfter; msiHostPid=$servicePid; hostPidAfter=$healthAfter.processId;
    source=$pin; predecessorAdmissionSha256=$fileDigest;
    canonicalAdmissionSha256=(Get-FileHash -LiteralPath $statePath).Hash
}
JsonFile (Join-Path $env:PE_OFFLOAD_DIR "installed-predecessor-status-$caseName.json") $details
if ($update.lifecycle.state -ne 'result' -or $update.lifecycle.outcome.status -ne $expectedStatus -or
    $update.requestId -ne $fixtureRequest -or $update.admittedPlanId -ne $fixturePlan -or
    $persisted.receipt.state -ne 'ok' -or $persisted.requestId -ne $fixtureRequest -or $persisted.planId -ne $fixturePlan -or
    $healthAfter.processId -ne $servicePid -or !$journalUnchanged -or $receiptsAfter.Count -ne ($expectedExisting+$rawHashes.Count)) {
    throw 'Installed predecessor status proof did not reconcile the original admission without dispatch.'
}

}
Assert-PreviousReceipt '1556d9d5-d839-493e-9a61-67152902cf38' '21830bb8-21bd-4215-8396-6f2e795a59f0' $false
Assert-PreviousReceipt '5a4ebd0d-f0cc-4c95-9070-869042f54fa0' 'd0a7b9a1-d100-42e3-ab5a-80f25dd94192' $true
