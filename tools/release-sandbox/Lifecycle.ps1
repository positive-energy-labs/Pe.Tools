# Installs, updates, fails to update and uninstalls a candidate on a machine that is thrown away afterwards.
# Start it with `mise run prove-installer lifecycle`. The steps every product shares come from the SDK in the candidate.
param(
  [Parameter(Mandatory)][string]$Candidate,
  [Parameter(Mandatory)][string]$Output,
  [string]$LoadReport,
  [switch]$ThrowawayMachine
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
. "$Candidate\sdk-release-sandbox\Machine.ps1"
. "$Candidate\sdk-release-sandbox\Msi.ps1"
Add-Type -Path "$Candidate\sdk-release-sandbox\Windows.cs" -ReferencedAssemblies System
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Start-InstallerProof @{ productName = 'Pe.Tools'; productId = 'Pe.Tools'; vendor = 'Positive Energy'; hostEntry = 'apps\host\Pe.Host.exe'; registryClassPattern = 'Pe\.Tools|PeTools' } $Output -ThrowawayMachine:$ThrowawayMachine
$root = $product.installRoot
$now = @{}

function Connect-Host($Claim) {
  $url = "http://127.0.0.1:$($Claim.port)"
  $page = Invoke-WebRequest "$url/" -UseBasicParsing -Headers @{ Accept = 'text/html' } -TimeoutSec 15
  Need ("$($page.Headers['Set-Cookie'])" -match 'pe-browser-host=([^;\s,]+)') 'The Host gave the browser no session'
  $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
  $session.Cookies.Add([Uri]"$url/", [Net.Cookie]::new('pe-browser-host', $Matches[1], '/'))
  @{ WebSession = $session; ContentType = 'application/json'; TimeoutSec = 30; Headers = @{ Origin = $url; 'Sec-Fetch-Site' = 'same-origin'; 'X-Pe-Runtime-Service' = 'host' } }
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
  $required = @('apps/host/Pe.Host.exe', 'apps/host/tray/Pe.Host.Tray.exe', 'apps/pea/pea.exe', 'apps/runtime/node.exe', 'shims/pea.cmd', 'cli/pe-revit/pe-revit.exe', 'cli/pe-revit-updater/Pe.Revit.Updater.exe') +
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
  $now.footprint = Get-Footprint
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
    Need ($run.exitCode -eq 0) "pe-revit $command failed: $($run.stdout) $($run.stderr)"
  }
  $pea = Invoke-Tool "$root\shims\pea.cmd" @('host', 'status', '--json')
  Need ($pea.exitCode -eq 0 -and !@(($pea.stdout | ConvertFrom-Json).sessions).Count) "pea host status exited $($pea.exitCode): $($pea.stdout) $($pea.stderr)"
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
  Invoke-WithoutDotnet {
    foreach ($run in (Invoke-Sdk @('version')), (Invoke-Sdk @('seat', 'status')), (Invoke-Tool "$root\cli\pe-revit-updater\Pe.Revit.Updater.exe" @('--help'))) {
      Need ($run.exitCode -eq 0) "A shipped tool needs .NET: $($run.stdout) $($run.stderr)"
    }
  }
}

Phase 'installed MCP finds no Revit' @('installer started the host') {
  $url = "http://127.0.0.1:$($now.claim.port)/pe/mcp"; $headers = @{ Accept = 'application/json, text/event-stream' }
  $call = { param($body) Invoke-WebRequest $url -Method Post -UseBasicParsing -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 6) -TimeoutSec 30 }
  $hello = & $call @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'installer-proof'; version = '1' } } }
  $headers['mcp-session-id'] = [string]$hello.Headers['mcp-session-id']; $headers['mcp-protocol-version'] = '2025-11-25'
  try {
    $null = & $call @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
    $null = Wait-Until 30 'pe_find reading this machine' {
      $answer = (& $call @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'pe_find'; arguments = @{} } }).Content | ConvertFrom-Json
      $machine = ($answer.result.content[0].text | ConvertFrom-Json).machine
      Need ($machine.host.instanceId -eq $now.claim.instanceId -and $machine.revit.sessions -is [array] -and !$machine.revit.sessions.Count) "pe_find answered: $($answer | ConvertTo-Json -Depth 5 -Compress)"
      $true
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

Complete-InstallerProof
