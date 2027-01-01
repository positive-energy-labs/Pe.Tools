# Installs, updates, fails to update and uninstalls a candidate on a machine that is thrown away afterwards.
# Start it with `mise run prove-installer lifecycle`. The steps every product shares come from the SDK in the candidate.
param(
  [Parameter(Mandatory)][string]$Candidate,
  [Parameter(Mandatory)][string]$Output,
  [string]$LoadReport,
  [switch]$ThrowawayMachine
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
. "$Candidate\sdk-release-sandbox\Machine.ps1"
. "$Candidate\sdk-release-sandbox\Msi.ps1"
Add-Type -Path "$Candidate\sdk-release-sandbox\Windows.cs" -ReferencedAssemblies System
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Start-InstallerProof @{ productName = 'Pe.Tools'; productId = 'Pe.Tools'; vendor = 'Positive Energy'; hostEntry = 'apps\host\Pe.Host.exe'; registryClassPattern = 'Pe\.Tools|PeTools' } $Output -ThrowawayMachine:$ThrowawayMachine
$root = $product.installRoot
$addins = $product.addinsRoot
$oldSdk = "$env:LOCALAPPDATA\Pe.Revit.Sdk"
$publishedVersion = '0.7.54'
$publishedUrl = 'https://github.com/positive-energy-labs/Pe.Tools/releases/download/v0.7.54/Pe.Tools-0.7.54.msi'
$publishedSha256 = 'EFBC94F0DA6CB5B2FEF229A6116AE5A0CEBBFC08BEB8A60D84E4A75A45E3FFCF'
$now = @{}

function Connect-Host($Claim) {
  $url = "http://127.0.0.1:$($Claim.port)"
  $page = Invoke-WebRequest "$url/" -UseBasicParsing -Headers @{ Accept = 'text/html' } -TimeoutSec 15
  Need ("$($page.Headers['Set-Cookie'])" -match 'pe-browser-host=([^;\s,]+)') 'The Host gave the browser no session'
  $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
  $session.Cookies.Add([Uri]"$url/", [Net.Cookie]::new('pe-browser-host', $Matches[1], '/'))
  @{ WebSession = $session; ContentType = 'application/json'; TimeoutSec = 30; Headers = @{ Origin = $url; 'Sec-Fetch-Site' = 'same-origin'; 'X-Pe-Runtime-Service' = 'host' } }
}

function Read-McpBody([string]$Text) {
  $trimmed = $Text.Trim()
  if ($trimmed -match '^\s*\{') { return $trimmed | ConvertFrom-Json }
  $lines = @($trimmed -split "`r?`n" | Where-Object { $_ -match '^data:\s*\{' })
  Need ($lines.Count -gt 0) "Unexpected MCP body: $trimmed"
  ($lines[-1] -replace '^data:\s*', '') | ConvertFrom-Json
}

function Get-Offer($Claim, [string]$Version) {
  $as = Connect-Host $Claim
  $offer = Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/host/update?recheck=1" @as
  Need ($offer.check.ok -and $offer.check.targetSemVer -eq $Version -and $offer.check.planId) "Expected an offer of $Version, got: $($offer | ConvertTo-Json -Compress -Depth 6)"
  $offer
}

function Confirm-ReachedFailure([string]$Log) {
  Need (Select-String -LiteralPath $Log -Pattern 'Executing op: CustomActionSchedule\(Action=PeProofFail' -Quiet) "The update was refused before it changed anything, so nothing had to roll back: $Log"
}

function Wait-LegacyHost([string]$Version, [string]$NotInstance = '', [int]$Seconds = 90) {
  Wait-Until $Seconds "Legacy Host $Version ready" {
    $claim = Read-Json "$root\state\service\host.json"
    if ($claim.token) { $null = $secrets.Add($claim.token) }
    $status = Read-Status $claim
    Need ($claim.version -eq $Version -and $claim.instanceId -ne $NotInstance -and $status.processId -eq $claim.pid) "Legacy host.json names $($claim.version), instance $($claim.instanceId)"
    $claim
  }
}

function Get-LegacyContext {
  $context = (Read-Shared "$root\state\service\host.context").Trim()
  $null = $secrets.Add($context)
  $context
}

function Invoke-LegacyAction($Claim, [string]$Key, $InputBody) {
  $context = Get-LegacyContext
  $id = [guid]::NewGuid().ToString()
  $url = "http://127.0.0.1:$($Claim.port)"
  $headers = @{ 'x-pe-context' = $context; 'X-Pe-Runtime-Service' = 'host' }
  $body = @{ id = $id; key = $Key; target = @{ kind = 'host' }; input = $InputBody } | ConvertTo-Json -Depth 12 -Compress
  $row = Invoke-RestMethod "$url/actions" -Method Post -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 30
  if ($row.state -eq 'running') {
    $row = Wait-Until 30 "Action $Key settling" {
      $rows = @(Invoke-RestMethod "$url/actions?id=$id&wait=5000" -Headers $headers -TimeoutSec 15)
      if ($rows.Count -and $rows[0].state -ne 'running') { $rows[0] }
    }
  }
  Need ($row.state -eq 'succeeded') "Action $Key ended $($row.state): $($row | ConvertTo-Json -Compress -Depth 8)"
  $row
}

function Invoke-LegacyCall($Claim, [string]$Key, $RequestBody = $null) {
  $context = Get-LegacyContext
  $url = "http://127.0.0.1:$($Claim.port)"
  $headers = @{ 'x-pe-context' = $context; 'X-Pe-Runtime-Service' = 'host' }
  $payload = if ($null -eq $RequestBody) { @{ key = $Key } } else { @{ key = $Key; request = $RequestBody } }
  Invoke-RestMethod "$url/call" -Method Post -Headers $headers -ContentType 'application/json' -Body ($payload | ConvertTo-Json -Depth 10 -Compress) -TimeoutSec 30
}

function Invoke-HostCall($Claim, [string]$Key, $RequestBody = $null) {
  $as = Connect-Host $Claim
  $payload = if ($null -eq $RequestBody) { @{ key = $Key } } else { @{ key = $Key; request = $RequestBody } }
  Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/call" -Method Post @as -Body ($payload | ConvertTo-Json -Depth 10 -Compress)
}

function New-LegacyUpdatePlan([string]$Current, [string]$Latest, [string]$Msi, [string]$Digest) {
  $url = "http://127.0.0.1:$($now.port)"
  $plan = [ordered]@{
    planId = [guid]::NewGuid().ToString(); observedAtUtc = [datetime]::UtcNow.ToString('o')
    product = 'Pe.Tools'; current = $Current; latest = $Latest; available = $true
    msi = @{ name = (Split-Path $Msi -Leaf); url = "$url/$(Split-Path $Msi -Leaf)"; digest = "sha256:$($Digest.ToLowerInvariant())"; size = (Get-Item $Msi).Length }
    feed = "$url/staged"; installedRoot = $root; blockers = @()
  }
  $null = New-Item -ItemType Directory -Force "$oldSdk\sessions\updates"
  [IO.File]::WriteAllText("$oldSdk\sessions\updates\$($plan.planId).plan.json", ($plan | ConvertTo-Json -Depth 10))
  return $plan.planId
}

function Request-LegacyUpdate([string]$PlanId) {
  $claim = Read-Json "$root\state\service\host.json"
  if ($claim.token) { $null = $secrets.Add($claim.token) }
  $context = Get-LegacyContext
  Wait-Until 60 '0.7.54 Host admitting the update' {
    $refusal = 'no refusal'
    try {
      $null = Invoke-WebRequest "http://127.0.0.1:$($claim.port)/host/update" -Method Post -Headers @{ 'x-pe-context' = $context } -ContentType 'application/json' `
        -Body "{`"planId`":`"$PlanId`"}" -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180
    } catch [Net.WebException] {
      $refusal = "$($_.Exception.Message) $($_.ErrorDetails.Message)"
      "$([datetime]::UtcNow.ToString('o')) $PlanId $refusal" | Add-Content "$out/legacy-update-answers.txt"
    }
    $admission = Read-Json "$root\state\host-update.json"
    Need ($admission.planId -eq $PlanId) $refusal
    $admission.requestId
  }
}

function Wait-LegacyUpdate([string]$RequestId) {
  $path = "$oldSdk\sessions\updates\$RequestId.progress.json"
  Wait-Until 300 'The 0.7.54 update finishing' { $record = Read-Json $path; if ($record.state -ne 'running') { $record } }
}

function Save-LegacyUpdate([string]$Name, [string]$RequestId) {
  $target = New-Item -ItemType Directory -Force "$out/updates/$Name"
  Get-ChildItem "$oldSdk\sessions\updates" -Filter "$RequestId*" -ErrorAction SilentlyContinue | Copy-Item -Destination $target.FullName -Recurse -Force
}

function Read-ShortcutTargets([string[]]$Shortcuts) {
  $shell = New-Object -ComObject WScript.Shell
  @($Shortcuts | ForEach-Object {
      $lnk = $shell.CreateShortcut($_)
      [ordered]@{ path = $_; target = $lnk.TargetPath; arguments = $lnk.Arguments }
    })
}

function Get-SeededHashes([string[]]$Paths) {
  @($Paths | ForEach-Object {
      $exists = Test-Path -LiteralPath $_
      [ordered]@{ path = $_; exists = $exists; sha256 = if ($exists) { (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash } else { $null } }
    })
}

function Confirm-SeededHashes($Expected) {
  $mismatches = @($Expected | Where-Object { !(Test-Path -LiteralPath $_.path) -or (Get-FileHash -LiteralPath $_.path -Algorithm SHA256).Hash -ne $_.sha256 })
  Need (!$mismatches.Count) "Seeded user files changed or missing: $($mismatches.path -join ', ')"
}

function Reset-CleanMachine {
  Get-InstalledProduct | ForEach-Object { $null = Invoke-Msi "/x $($_.PSChildName)" "reset-$($_.DisplayVersion)" }
  Get-Process Pe.Host, Pe.Host.Tray, Revit -ErrorAction SilentlyContinue | Stop-Process -Force
  $docsPe = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Pe.Tools'
  Wait-Until 30 'Clearing machine before 0.7.54 install' {
    foreach ($path in $root, $product.sdkStateRoot, $oldSdk, $addins, $docsPe) {
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop }
    }
    $true
  } | Out-Null
}

try {
  Phase 'candidate identity' @() {
    $now.candidate = Read-Candidate $Candidate
    $parts = [version]($now.candidate.version -replace '-.*')
    $now.later = "$($parts.Major).$($parts.Minor).$($parts.Build + 1)"; $now.later2 = "$($parts.Major).$($parts.Minor).$($parts.Build + 2)"
    $now.candidate
  }

  Phase 'watcher sees a console' @() { Confirm-WindowWatcher }

  Phase 'expected files' @('candidate identity') {
    $now.expected = Expand-Msi $now.candidate.msi "$work\image"
    $now.manifest = "$work\image\LocalApp\Positive Energy\Pe.Tools\product.install.json"
    $required = @('apps/host/Pe.Host.exe', 'apps/host/tray/Pe.Host.Tray.exe', 'apps/pea/pea.exe', 'apps/runtime/node.exe', 'shims/pea.cmd', 'cli/pe-sdk/pe-sdk.exe', 'cli/pe-sdk-updater/PeSdk.Updater.exe') +
      @((Read-Json $now.manifest).years | ForEach-Object { "Addins/$_/PeTools.addin"; "addins/Pe.App/$_/Pe.App.dll" })
    $absent = @($required | Where-Object { !$now.expected[$_] })
    Need (!$absent.Count) "The MSI lacks: $($absent -join ', ')"
    @{ files = $now.expected.Count; required = $required.Count }
  }

  Phase 'later releases built' @('expected files') {
    New-LaterMsi $now.candidate.msi $now.manifest $now.later "$work\next.msi"
    New-LaterMsi $now.candidate.msi $now.manifest $now.later2 "$work\next2.msi"
    New-LaterMsi $now.candidate.msi $now.manifest $now.later "$work\failing.msi" -Failing
  }

  Phase 'clean install' @('expected files') {
    $now.footprint = @(Get-Footprint)
    $result = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'clean-install'
    $now.files = @(Add-UserFiles)
    $result
  }

  Phase 'installer started the host' @('clean install') { $now.claim = Wait-Host $now.candidate.version; Format-Claim $now.claim }

  Phase 'installed files match the MSI' @('clean install') { Confirm-InstalledFiles $now.expected }

  Phase 'PATH, autostart and shortcuts' @('clean install') {
    $found = Read-Profile
    Need ($found.path -eq 1 -and $found.autostart -eq "`"$root\apps\host\Pe.Host.exe`"" -and $found.shortcuts.Count -ge 1) "Found: $($found | ConvertTo-Json -Compress)"
    $found
  }

  Phase 'installed tools and pea shim' @('installer started the host') {
    foreach ($command in @('version'), @('doctor'), @('update', 'status')) {
      $run = Invoke-Sdk $command
      Need ($run.exitCode -eq 0) "pe-sdk $command failed: $($run.stdout) $($run.stderr)"
    }
    $pea = Invoke-Tool "$root\shims\pea.cmd" @('find', '--json')
    Need ($pea.exitCode -eq 0) "pea find exited $($pea.exitCode): $($pea.stdout) $($pea.stderr)"
    $parsed = $pea.stdout | ConvertFrom-Json
    Need ($parsed.machine.host.instanceId -eq $now.claim.instanceId -and $parsed.machine.sessions -is [array] -and !$parsed.machine.sessions.Count) "pea find answered: $($pea.stdout)"
    @{ instanceId = $parsed.machine.host.instanceId; sessions = $parsed.machine.sessions.Count }
  }

  Phase 'load report read by the installed reader' @('clean install') {
    $report = "$work\sample.r10"; $scratch = "$root\cache\scratch"
    $made = Invoke-Tool "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\SampleReport.ps1", '-Path', $report)
    Need ($made.exitCode -eq 0) "The sample report was not written: $($made.stderr)"
    if ($LoadReport) { Copy-Item -LiteralPath $LoadReport $report -Force }
    [IO.File]::WriteAllText("$work\request.json", (@{ filePath = $report } | ConvertTo-Json))
    $reader = (Read-Json "$root\product.install.json").payloads | Where-Object name -eq 'rhvac'
    $run = Invoke-Tool "$root\apps\rhvac\$($reader.entry)" @('--lane', 'installed', '--root', $root, 'inspect', '--input', "$work\request.json", '--output', "$work\read.json")
    Need ($run.exitCode -eq 0) "The reader exited $($run.exitCode): $(if (!$LoadReport) { $run.stderr })"
    $read = Read-Json "$work\read.json"
    Need ($read.source.sha256 -eq (Get-FileHash $report).Hash -and $read.tables.Room -and $read.tables.System.rows.Count) 'The reader read another report, no rooms table or no system'
    Need (!(Get-ChildItem $scratch -Filter 'pe-rhvac-*')) 'The reader left working folders in scratch'
    @{ sha256 = $read.source.sha256; rooms = $read.tables.Room.rows.Count; systems = $read.tables.System.rows.Count }
  }

  Phase 'tools start without system .NET' @('clean install') {
    $nugetPath = "$env:LOCALAPPDATA\NuGet"
    $hadNugetBefore = Test-Path -LiteralPath $nugetPath
    Invoke-WithoutDotnet {
      foreach ($run in (Invoke-Sdk @('version')), (Invoke-Sdk @('seat', 'status')), (Invoke-Tool "$root\cli\pe-sdk-updater\PeSdk.Updater.exe" @('--help'))) {
        Need ($run.exitCode -eq 0) "A shipped tool needs .NET: $($run.stdout) $($run.stderr)"
      }
    }
    if (!$hadNugetBefore -and (Test-Path -LiteralPath $nugetPath)) {
      $now.footprint = @($now.footprint) + $nugetPath
    }
  }

  Phase 'installed MCP finds no Revit' @('installer started the host') {
    $url = "http://127.0.0.1:$($now.claim.port)/pe/mcp"; $headers = @{ Accept = 'application/json, text/event-stream' }
    $call = { param($body) Invoke-WebRequest $url -Method Post -UseBasicParsing -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 6) -TimeoutSec 30 }
    $hello = & $call @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'installer-proof'; version = '1' } } }
    $headers['mcp-session-id'] = [string]$hello.Headers['mcp-session-id']; $headers['mcp-protocol-version'] = '2025-11-25'
    try {
      $null = & $call @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
      Wait-Until 30 'find reading this machine' {
        $raw = (& $call @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'find'; arguments = @{} } }).Content
        $answer = Read-McpBody $raw
        $machine = ($answer.result.content[0].text | ConvertFrom-Json).machine
        Need ($machine.host.instanceId -eq $now.claim.instanceId -and $machine.sessions -is [array] -and !$machine.sessions.Count) "find answered: $($answer | ConvertTo-Json -Depth 5 -Compress)"
        @{ instanceId = $machine.host.instanceId; sessions = $machine.sessions.Count }
      }
    } finally { $null = Invoke-WebRequest $url -Method Delete -UseBasicParsing -Headers $headers -TimeoutSec 10 }
  }

  Phase 'tray window shown' @('PATH, autostart and shortcuts', 'installer started the host') {
    Start-Process ((Read-Profile).shortcuts[0])
    Wait-Until 60 'The tray window appearing' {
      $trays = @(Get-Process Pe.Host.Tray -ErrorAction Stop).Id
      [PeWindows]::Find('Pe.Tools', $true) | Where-Object { $_.Pid -in $trays } | Select-Object -First 1
    }
  }

  Phase 'Revit with Pe.Tools blocks an update' @('later releases built', 'installer started the host') {
    Invoke-WithRevitStandIn "$root\addins\Pe.App\2023\Pe.App.dll" {
      $before = Get-InstallMark
      $null = Invoke-Msi "/i `"$work\next.msi`"" 'install-with-revit-open' 1603
      Need ((Get-InstallMark) -eq $before) 'A blocked install changed the installation or its host'
    }
  }

  Phase 'failed update rolls back cleanly' @('later releases built', 'installer started the host') {
    $null = Invoke-Msi "/i `"$work\failing.msi`"" 'failing-update' 1603
    Confirm-ReachedFailure "$work\failing-update.log"
    $now.claim = Wait-Host $now.candidate.version
    $null = Confirm-InstalledFiles $now.expected
    Need (@(Get-InstalledProduct).Count -eq 1) "Rollback left $(@(Get-InstalledProduct).Count) registered products"
    Confirm-UserFiles $now.files
    Format-Claim $now.claim
  }

  Phase 'the host updates itself and sees the next release' @('later releases built', 'installer started the host') {
    $cert = New-ProofCertificate
    try {
      Publish-ProofRelease $cert "$work\next.msi" $now.later 1
      $before = Read-Json $product.serviceClaim
      $as = Connect-Host $before; $url = "http://127.0.0.1:$($before.port)/host/update"
      $null = Invoke-RestMethod "$url/automatic" -Method Post @as -Body '{"enabled":false}'
      $offer = Get-Offer $before $now.later
      $applied = Invoke-RestMethod $url -Method Post @as -Body (@{ planId = $offer.check.planId; surface = 'web' } | ConvertTo-Json -Compress)
      Need ($applied.accepted -and $applied.status -eq 'installing') "The Host did not start the update: $($applied | ConvertTo-Json -Compress -Depth 6)"
      $claim = Wait-Host $now.later $before.instanceId 150
      $receipt = Wait-Until 90 'The updater recording the install and a healthy Host' {
        $latest = (Invoke-Sdk @('update', 'status', '--product-id', 'Pe.Tools')).body.latestReceipts
        if ($latest.install -and $latest.successorHealth) { $latest }
      }
      Need ($receipt.install.succeeded -and [int]$receipt.install.msiExitCode -eq 0) "The installer exited $($receipt.install.msiExitCode): $($receipt.install.detail)"
      Need ($receipt.successorHealth.healthy -and $receipt.successorHealth.observedVersion -eq $now.later) "The new Host is not healthy: $($receipt.successorHealth | ConvertTo-Json -Compress)"
      Confirm-UserFiles $now.files
      Need (@(Get-InstalledProduct).Count -eq 1) "The update left $(@(Get-InstalledProduct).Count) registered products"
      Publish-ProofRelease $cert "$work\next2.msi" $now.later2 2
      $next = Get-Offer $claim $now.later2
      Need ($next.phase -ne 'succeeded' -and $next.check.planId -ne $receipt.planId) "The finished update hides the next offer: $($next | ConvertTo-Json -Compress -Depth 6)"
      Format-Claim $claim
    } finally { Remove-ProofRelease; Remove-ProofCertificate $cert }
  }

  Phase 'uninstall leaves only user data' @('clean install') { Uninstall-Product $now.footprint $now.files }

  Phase '0.7.54 clean install and state seeded' @('uninstall leaves only user data', 'later releases built') {
    Reset-CleanMachine
    $oldMsi = "$work\published-$publishedVersion.msi"
    Invoke-WebRequest -Uri $publishedUrl -OutFile $oldMsi -UseBasicParsing -TimeoutSec 180
    $oldHash = (Get-FileHash -LiteralPath $oldMsi -Algorithm SHA256).Hash
    Need ($oldHash -eq $publishedSha256) "Downloaded $publishedVersion MSI hash $oldHash != expected $publishedSha256"
    $null = Invoke-Msi "/i `"$oldMsi`"" "install-$publishedVersion"
    $claim = Wait-LegacyHost $publishedVersion
    $oldProcs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
    Need ($oldProcs.Count -eq 1 -and $oldProcs[0] -eq "$root\bin\host\Pe.Host.exe") "0.7.54 Host processes: $($oldProcs -join ', ')"
    Need (Test-Path -LiteralPath "$root\state\service\host.json") '0.7.54 missing state\service\host.json'
    Need (Test-Path -LiteralPath "$addins\2026\Pe.App.addin") '0.7.54 missing Addins\2026\Pe.App.addin'

    $ctx = Get-LegacyContext
    $headers = @{ 'x-pe-context' = $ctx; 'X-Pe-Runtime-Service' = 'host' }
    $base = "http://127.0.0.1:$($claim.port)"
    $null = Invoke-RestMethod "$base/host/update/automatic" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"enabled":false}' -TimeoutSec 15
    $pubBody = @{
      kind = 'page'; slug = 'upgrade-proof-page'; title = 'Upgrade Proof Page'
      html = '<!doctype html><title>Upgrade Proof</title><p>Seeded in 0.7.54</p>'
    } | ConvertTo-Json -Compress
    $pub = Invoke-RestMethod "$base/pe/pages/publish" -Method Post -Headers $headers -ContentType 'application/json' -Body $pubBody -TimeoutSec 30
    Need ($pub.ok -and $pub.slug -eq 'upgrade-proof-page') "page.publish returned: $($pub | ConvertTo-Json -Compress)"

    $promoted = Invoke-LegacyAction $claim 'pod.promote' @{ page = 'upgrade-proof-page'; id = 'upgrade-proof-pod'; name = 'Upgrade Proof Pod' }
    $pageKey = $promoted.result.key
    Need ($pageKey -eq 'page:@upgrade-proof-pod/pages/upgrade-proof-page') "Unexpected promoted key: $pageKey"

    $savedJson = '{"seededIn":"0.7.54","flowCfm":525,"notes":"real-user-state"}'
    $null = Invoke-LegacyAction $claim 'pod.member.write' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json'; content = $savedJson }
    $null = Invoke-LegacyAction $claim 'settings.tiers.write' @{ owner = 'toolbar'; tier = 'user'; path = @('ribbon'); value = $pageKey; expectedSha256 = $null }

    $podsBefore = Invoke-LegacyCall $claim 'pod.list'
    $memberBefore = Invoke-LegacyCall $claim 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json' }
    $tiersBefore = Invoke-LegacyCall $claim 'settings.tiers.read' @{ owner = 'toolbar' }
    Need (@($podsBefore.pods | Where-Object id -eq 'upgrade-proof-pod').Count -eq 1) '0.7.54 pod.list missing seeded pod'
    Need ($memberBefore.content -eq $savedJson) "0.7.54 pod.member.read mismatch: $($memberBefore.content)"
    $userTierBefore = @($tiersBefore.tiers | Where-Object tier -eq 'user')[0]
    Need ($userTierBefore.json.ribbon -eq $pageKey) "0.7.54 settings.tiers.read mismatch: $($tiersBefore | ConvertTo-Json -Compress -Depth 6)"

    $docsPe = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Pe.Tools'
    $seededPaths = @(
      "$docsPe\Pods\upgrade-proof-pod\pod.json",
      "$docsPe\Pods\upgrade-proof-pod\pages\upgrade-proof-page\index.html",
      "$docsPe\Pods\upgrade-proof-pod\data\saved-values.json",
      "$docsPe\Settings\toolbar.json"
    )
    $now.seeded = Get-SeededHashes $seededPaths
    Need (@($now.seeded | Where-Object { !$_.exists }).Count -eq 0) "Missing seeded files: $($now.seeded | ConvertTo-Json -Compress)"
    $now.savedJson = $savedJson
    $now.pageKey = $pageKey
    Save-Json ([ordered]@{ host = Format-Claim $claim; seeded = $now.seeded; autostart = (Read-Profile).autostart }) "$out/upgrade-state-before.json"

    $served = (New-Item -ItemType Directory -Force "$work\served").FullName
    Copy-Item -LiteralPath $now.candidate.msi -Destination $served -Force
    Copy-Item -LiteralPath "$work\failing.msi" -Destination $served -Force
    $now.servedCandidate = Join-Path $served (Split-Path $now.candidate.msi -Leaf)
    $now.servedFailing = Join-Path $served 'failing.msi'
    $portFile = "$work\served-port.txt"
    if (Test-Path -LiteralPath $portFile) { Remove-Item -LiteralPath $portFile -Force }
    $server = Start-Process "$work\image\LocalApp\Positive Energy\Pe.Tools\apps\runtime\node.exe" -ArgumentList (Join-Arguments @("$PSScriptRoot\staged-asset.mjs", $served, $portFile)) -WindowStyle Hidden -PassThru
    $now.server = $server.Id
    $now.port = [int](Wait-Until 15 'The loopback asset server starting' { Get-Content $portFile -ErrorAction Stop })
    @{ host = Format-Claim $claim; seededFiles = $now.seeded.Count; serverPort = $now.port }
  }

  Phase '0.7.54 refuses update with bad hash' @('0.7.54 clean install and state seeded') {
    $before = Read-Json "$root\state\service\host.json"
    if ($before.token) { $null = $secrets.Add($before.token) }
    $wrongHash = (Get-FileHash -LiteralPath $now.servedFailing -Algorithm SHA256).Hash
    $reqId = Request-LegacyUpdate (New-LegacyUpdatePlan $publishedVersion $now.candidate.version $now.servedCandidate $wrongHash)
    $record = Wait-LegacyUpdate $reqId
    Save-LegacyUpdate '0.7.54-bad-hash' $reqId
    Need ($record.state -eq 'failed' -and $record.code -eq 'update.download-failed') "Bad-hash record: $($record | ConvertTo-Json -Compress -Depth 6)"
    Need (!$record.installer -and !(Test-Path "$oldSdk\sessions\updates\$reqId.progress.json.msi.log")) 'An installer ran on a tampered download'
    $after = Wait-LegacyHost $publishedVersion '' 30
    Need ($after.instanceId -eq $before.instanceId) "0.7.54 instance changed on bad hash: $($before.instanceId) -> $($after.instanceId)"
    Confirm-SeededHashes $now.seeded
    @{ state = $record.state; code = $record.code; host = Format-Claim $after }
  }

  Phase '0.7.54 survives failing installer rollback' @('0.7.54 clean install and state seeded') {
    $before = Read-Json "$root\state\service\host.json"
    if ($before.token) { $null = $secrets.Add($before.token) }
    $failHash = (Get-FileHash -LiteralPath $now.servedFailing -Algorithm SHA256).Hash
    $reqId = Request-LegacyUpdate (New-LegacyUpdatePlan $publishedVersion $now.later $now.servedFailing $failHash)
    $record = Wait-LegacyUpdate $reqId
    Save-LegacyUpdate '0.7.54-failing-msi' $reqId
    $msiLog = "$oldSdk\sessions\updates\$reqId.progress.json.msi.log"
    if (Test-Path -LiteralPath $msiLog) { Confirm-ReachedFailure $msiLog }
    Need ($record.state -eq 'failed' -and $record.exitCode -eq 1603) "Failing-MSI record: $($record | ConvertTo-Json -Compress -Depth 6)"
    $after = Wait-LegacyHost $publishedVersion '' 90
    $procs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
    Need ($procs.Count -eq 1 -and $procs[0] -eq "$root\bin\host\Pe.Host.exe") "Host processes after rollback: $($procs -join ', ')"
    Need (@(Get-InstalledProduct).Count -eq 1) "Rollback left $(@(Get-InstalledProduct).Count) registered products"
    Confirm-SeededHashes $now.seeded
    $memberAfterFail = Invoke-LegacyCall $after 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json' }
    Need ($memberAfterFail.content -eq $now.savedJson) 'User state unreadable after rollback'
    @{ state = $record.state; exitCode = $record.exitCode; host = Format-Claim $after }
  }

  Phase '0.7.54 updates itself to 0.7.55' @('0.7.54 clean install and state seeded') {
    $before = Read-Json "$root\state\service\host.json"
    if ($before.token) { $null = $secrets.Add($before.token) }
    $reqId = Request-LegacyUpdate (New-LegacyUpdatePlan $publishedVersion $now.candidate.version $now.servedCandidate $now.candidate.sha256)
    $record = Wait-LegacyUpdate $reqId
    Save-LegacyUpdate '0.7.54-to-0.7.55' $reqId
    if ($record.exitCode -in 0, 3010) {
      $deadline = [datetime]::UtcNow.AddSeconds(20)
      while ([datetime]::UtcNow -lt $deadline -and !(Test-Path -LiteralPath $product.serviceClaim)) { Start-Sleep -Milliseconds 500 }
    } else {
      Start-Sleep -Seconds 3
    }

    $profile = Read-Profile
    $hostProcs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ pid = $_.Id; path = $_.Path } })
    $trayProcs = @(Get-Process Pe.Host.Tray -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ pid = $_.Id; path = $_.Path } })
    $addinFiles = @(Get-ChildItem $addins -Recurse -File -Filter '*.addin' -ErrorAction SilentlyContinue | ForEach-Object {
        [ordered]@{ rel = $_.FullName.Substring($addins.Length + 1); text = (Get-Content -LiteralPath $_.FullName -Raw) }
      })
    $products = @(Get-InstalledProduct | ForEach-Object { [ordered]@{ code = $_.PSChildName; name = $_.DisplayName; version = $_.DisplayVersion } })
    $newClaimExists = Test-Path -LiteralPath $product.serviceClaim
    $oldClaimExists = Test-Path -LiteralPath "$root\state\service\host.json"
    $httpStatus = $null
    try {
      if ($newClaimExists) {
        $c = Read-Json $product.serviceClaim
        if ($c.token) { $null = $secrets.Add($c.token) }
        $httpStatus = Read-Status $c
      } else {
        $httpStatus = Invoke-RestMethod 'http://127.0.0.1:5180/host/status' -TimeoutSec 5
      }
    } catch { $httpStatus = @{ error = $_.Exception.Message } }

    $snapshot = [ordered]@{
      updaterRecord = $record
      hostProcesses = $hostProcs
      trayProcesses = $trayProcs
      oldHostExeExists = Test-Path -LiteralPath "$root\bin\host\Pe.Host.exe"
      oldBinHostExists = Test-Path -LiteralPath "$root\bin\host"
      newHostExeExists = Test-Path -LiteralPath "$root\apps\host\Pe.Host.exe"
      oldClaimExists = $oldClaimExists
      newClaimExists = $newClaimExists
      profile = [ordered]@{
        pathCount = $profile.path
        autostart = $profile.autostart
        shortcuts = Read-ShortcutTargets $profile.shortcuts
      }
      addins = $addinFiles
      registeredProducts = $products
      httpStatusImmediate = $httpStatus
      seededAfter = Get-SeededHashes @($now.seeded | ForEach-Object path)
    }
    Save-Json $snapshot "$out/upgrade-after-snapshot.json"

    Need ($record.state -eq 'ok' -and $record.exitCode -in 0, 3010) "0.7.54 updater recorded state=$($record.state) code=$($record.code) exitCode=$($record.exitCode) detail=$($record.detail)"
    $newClaim = Wait-Host $now.candidate.version $before.instanceId 90
    $newStatus = Read-Status $newClaim
    Need ($newStatus.commit -eq $now.candidate.sourceRevision) "Upgraded Host commit $($newStatus.commit) != $($now.candidate.sourceRevision)"

    $finalHostProcs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
    Need ($finalHostProcs.Count -eq 1 -and $finalHostProcs[0] -eq "$root\apps\host\Pe.Host.exe") "Expected exactly 1 new Host, found: $($finalHostProcs -join ', ')"
    Need (!(Test-Path -LiteralPath "$root\bin\host\Pe.Host.exe")) 'Old bin\host\Pe.Host.exe was left behind'
    Need ($profile.path -eq 1) "Expected 1 shims PATH entry, found $($profile.path)"
    Need ($profile.autostart -eq "`"$root\apps\host\Pe.Host.exe`"") "Autostart points to: $($profile.autostart)"
    $shortcuts = Read-ShortcutTargets $profile.shortcuts
    Need ($shortcuts.Count -ge 1 -and @($shortcuts | Where-Object { $_.target -notlike "$root\apps\host\*" }).Count -eq 0) "Shortcuts point to: $($shortcuts | ConvertTo-Json -Compress)"
    Need (@(Get-InstalledProduct).Count -eq 1) "Upgrade left $(@(Get-InstalledProduct).Count) registered products"

    $staleAddins = @($addinFiles | Where-Object { $_.rel -match '(^|\\)Pe\.App\.addin$' })
    Need (!$staleAddins.Count) "Stale 0.7.54 add-in manifests remain: $($staleAddins.rel -join ', ')"
    $addin2026 = @($addinFiles | Where-Object { $_.rel -eq '2026\PeTools.addin' })[0]
    Need ($addin2026 -and $addin2026.text -match [regex]::Escape("$root\addins\Pe.App\2026\Pe.App.dll")) "2026 PeTools.addin missing or wrong target"

    $pea = Invoke-Tool "$root\shims\pea.cmd" @('find', '--json')
    Need ($pea.exitCode -eq 0) "pea find after upgrade exited $($pea.exitCode): $($pea.stdout) $($pea.stderr)"
    $peaParsed = $pea.stdout | ConvertFrom-Json
    Need ($peaParsed.machine.host.instanceId -eq $newClaim.instanceId) "pea find found wrong host: $($peaParsed.machine.host.instanceId) vs $($newClaim.instanceId)"

    Start-Process $profile.shortcuts[0]
    $trayShown = Wait-Until 60 'Upgraded tray window appearing' {
      $trays = @(Get-Process Pe.Host.Tray -ErrorAction Stop).Id
      [PeWindows]::Find('Pe.Tools', $true) | Where-Object { $_.Pid -in $trays } | Select-Object -First 1
    }

    Confirm-SeededHashes $now.seeded
    $podsAfter = Invoke-HostCall $newClaim 'pod.list'
    $memberAfter = Invoke-HostCall $newClaim 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json' }
    $tiersAfter = Invoke-HostCall $newClaim 'settings.tiers.read' @{ owner = 'toolbar' }
    Save-Json ([ordered]@{ pods = $podsAfter; member = $memberAfter; tiers = $tiersAfter }) "$out/upgrade-readback.json"
    Need (@($podsAfter.pods | Where-Object id -eq 'upgrade-proof-pod').Count -eq 1) '0.7.55 pod.list missing seeded pod'
    Need ($memberAfter.content -eq $now.savedJson) "0.7.55 pod.member.read mismatch: $($memberAfter.content)"
    $userTierAfter = @($tiersAfter.tiers | Where-Object tier -eq 'user')[0]
    Need ($userTierAfter.json.ribbon -eq $now.pageKey) "0.7.55 settings.tiers.read mismatch: $($tiersAfter | ConvertTo-Json -Compress -Depth 6)"

    [ordered]@{
      host = Format-Claim $newClaim
      commit = $newStatus.commit
      hostCount = $finalHostProcs.Count
      trayPid = $trayShown.Pid
      seededVerified = $now.seeded.Count
    }
  }
} finally {
  if ($now.server) { Stop-Process -Id $now.server -Force -ErrorAction SilentlyContinue }
}

Complete-InstallerProof
