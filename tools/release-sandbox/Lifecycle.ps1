# Installs, updates, fails to update and uninstalls a candidate on a machine that is thrown away afterwards.
# Start it with `mise run prove-installer lifecycle`. The steps every product shares come from the SDK in the candidate.
param(
  [Parameter(Mandatory)][string]$Candidate,
  [Parameter(Mandatory)][string]$Output,
  [string]$LoadReport,
  [ValidateSet('', 'candidate', 'legacy', 'interrupted')][string]$Part,
  [switch]$ThrowawayMachine
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
. "$Candidate\sdk-release-sandbox\Machine.ps1"
. "$Candidate\sdk-release-sandbox\Msi.ps1"
Add-Type -Path "$Candidate\sdk-release-sandbox\Windows.cs" -ReferencedAssemblies System
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Security
Start-InstallerProof @{ productName = 'Pe.Tools'; productId = 'Pe.Tools'; vendor = 'Positive Energy'; hostEntry = 'apps\host\Pe.Host.exe'; registryClassPattern = 'Pe\.Tools|PeTools' } $Output -ThrowawayMachine:$ThrowawayMachine
$root = $product.installRoot
$addins = $product.addinsRoot
$oldSdk = "$env:LOCALAPPDATA\Pe.Revit.Sdk"
$docsPe = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Pe.Tools'
$published054 = @{
  version = '0.7.54'
  url     = 'https://github.com/positive-energy-labs/Pe.Tools/releases/download/v0.7.54/Pe.Tools-0.7.54.msi'
  sha256  = 'EFBC94F0DA6CB5B2FEF229A6116AE5A0CEBBFC08BEB8A60D84E4A75A45E3FFCF'
}
$published042 = @{
  version = '0.7.42'
  url     = 'https://github.com/positive-energy-labs/Pe.Tools/releases/download/v0.7.42/Pe.Tools-0.7.42.msi'
  sha256  = 'EAB9576D3625BE0FD31DE9955606A777A25DFDD732A27EE852BB9F4AB6185CAF'
}
$now = @{ certificates = [Collections.Generic.HashSet[string]]::new() }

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

function Invoke-McpFind($Claim) {
  $url = "http://127.0.0.1:$($Claim.port)/pe/mcp"; $headers = @{ Accept = 'application/json, text/event-stream' }
  $call = { param($body) Invoke-WebRequest $url -Method Post -UseBasicParsing -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 6) -TimeoutSec 30 }
  $hello = & $call @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'installer-proof'; version = '1' } } }
  $headers['mcp-session-id'] = [string]$hello.Headers['mcp-session-id']; $headers['mcp-protocol-version'] = '2025-11-25'
  try {
    $null = & $call @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
    Wait-Until 30 'find reading this machine' {
      $raw = (& $call @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'find'; arguments = @{} } }).Content
      $answer = Read-McpBody $raw
      $payload = $answer.result.content[0].text | ConvertFrom-Json
      Need ($payload.machine.host.instanceId -eq $Claim.instanceId -and $payload.machine.sessions -is [array] -and !$payload.machine.sessions.Count) "find answered: $($answer | ConvertTo-Json -Depth 5 -Compress)"
      $payload
    }
  } finally { $null = Invoke-WebRequest $url -Method Delete -UseBasicParsing -Headers $headers -TimeoutSec 10 }
}

function Get-Offer($Claim, [string]$Version) {
  $as = Connect-Host $Claim
  $offer = Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/host/update?recheck=1" @as
  Need ($offer.check.ok -and $offer.check.targetSemVer -eq $Version -and $offer.check.planId) "Expected an offer of $Version, got: $($offer | ConvertTo-Json -Compress -Depth 6)"
  $offer
}

function Get-Problem($Claim) {
  $as = Connect-Host $Claim
  $update = Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/host/update?recheck=1" @as
  Need (!$update.check -and $update.planLeg.error) "Expected a refusal, got: $($update | ConvertTo-Json -Compress -Depth 6)"
  $update.planLeg.error
}

function Request-Update($Claim, [string]$PlanId) {
  $as = Connect-Host $Claim
  try { Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/host/update" -Method Post @as -Body (@{ planId = $PlanId; surface = 'web' } | ConvertTo-Json -Compress) }
  catch [Net.WebException] { $_.ErrorDetails.Message | ConvertFrom-Json }
}

# What the Content homes setting does when a person picks another firm folder.
function Set-FirmFolder($Claim, [string]$Path) {
  $as = Connect-Host $Claim
  $null = Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/pe/homes" -Method Put @as -Body (@{ firm = $Path } | ConvertTo-Json -Compress)
}

function Edit-LastByte([string]$Path) {
  $file = [IO.File]::Open($Path, 'Open', 'ReadWrite')
  try {
    $null = $file.Seek(-1, 'End'); $byte = $file.ReadByte()
    $null = $file.Seek(-1, 'End'); $file.WriteByte($byte -bxor 255)
  } finally { $file.Dispose() }
}

# The folder `pe-sdk package --candidate` would write for a later version that ships this key file.
function New-KeyedCandidate([string]$Version, [string]$KeyFile, $SignWith) {
  $folder = (New-Item -ItemType Directory -Force "$work\candidate-$Version").FullName
  $msi = "$folder\Pe.Tools-$Version.msi"
  New-LaterMsi $now.candidate.msi $now.manifest $Version $msi -Replace @{ 'release-keys.json' = $KeyFile }
  if ($SignWith) {
    $null = Set-AuthenticodeSignature -FilePath $msi -Certificate $SignWith -HashAlgorithm SHA256
  }
  $signer = (Get-AuthenticodeSignature -LiteralPath $msi).SignerCertificate
  Need ("$($signer.Thumbprint)" -eq "$($SignWith.Thumbprint)") "$msi is signed by '$($signer.Subject)'"
  $receipt = Read-Json (Get-ChildItem $Candidate -Filter '*.installer.json').FullName
  $receipt.releaseVersion = $Version; $receipt.msiProductVersion = $Version
  $receipt.sha256 = (Get-FileHash -LiteralPath $msi).Hash.ToLowerInvariant()
  $receipt | ConvertTo-Json -Depth 6 | Set-Content "$folder\Pe.Tools-$Version.installer.json" -Encoding UTF8
  $folder
}

# Runs the release command the way a person does, against a key file and a feed that belong to this proof.
function Invoke-Publisher([string[]]$Arguments, [int]$Expect = 0) {
  $run = Invoke-Tool "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" (@('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\..\publish-release.ps1",
      '-Keys', $now.keys, '-PeSdk', "$root\cli\pe-sdk\pe-sdk.exe") + $Arguments) 300
  foreach ($certificate in Get-ChildItem Cert:\CurrentUser\My | Where-Object Subject -eq 'CN=Pe.Tools release key') { $null = $now.certificates.Add($certificate.Thumbprint) }
  Need ($run.exitCode -eq $Expect) "publish-release $($Arguments -join ' ') exited $($run.exitCode): $($run.stdout) $($run.stderr)"
  "$($run.stdout) $($run.stderr)" -replace '\s+', ' '
}

function Get-TrustedThumbprints {
  @((Read-Json $now.keys).certificates | Where-Object { $_ } | ForEach-Object { [Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]][Convert]::FromBase64String($_)).Thumbprint })
}

# What the build does to the committed key file: adds the floor.
function Save-ShippedKeys([string]$Name, [long]$Floor = 1700000000) {
  $path = "$work\$Name"
  [IO.File]::WriteAllText($path, (@{ certificates = @((Read-Json $now.keys).certificates); trustedGenerationFloor = $Floor } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
  $path
}

function Write-ListSignature([string]$Thumbprint) {
  $cms = [Security.Cryptography.Pkcs.SignedCms]::new([Security.Cryptography.Pkcs.ContentInfo]::new([IO.File]::ReadAllBytes("$($now.feed)\releases.json")), $true)
  $signer = [Security.Cryptography.Pkcs.CmsSigner]::new((Get-Item "Cert:\CurrentUser\My\$Thumbprint"))
  $signer.DigestAlgorithm = [Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1'); $signer.IncludeOption = 'EndCertOnly'
  $cms.ComputeSignature($signer, $false)
  [IO.File]::WriteAllBytes("$($now.feed)\releases.json.p7s", $cms.Encode())
}

function Remove-ReleaseKey([string]$Thumbprint) {
  Remove-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint" -DeleteKey -ErrorAction SilentlyContinue
}

function Update-ThroughHost([string]$From, [string]$Version) {
  $before = Wait-Host $From
  $applied = Request-Update $before (Get-Offer $before $Version).check.planId
  Need ($applied.accepted -and $applied.status -eq 'installing') "The Host did not start the update: $($applied | ConvertTo-Json -Compress -Depth 6)"
  $claim = Wait-Host $Version $before.instanceId 150
  $receipt = Wait-Until 90 'The updater recording the install and a healthy Host' {
    $latest = (Invoke-Sdk @('update', 'status', '--product-id', 'Pe.Tools')).body.latestReceipts
    if ($latest.install -and $latest.successorHealth.observedVersion -eq $Version) { $latest }
  }
  Need ($receipt.install.succeeded -and [int]$receipt.install.msiExitCode -eq 0) "The installer exited $($receipt.install.msiExitCode): $($receipt.install.detail)"
  Need ($receipt.successorHealth.healthy) "The new Host is not healthy: $($receipt.successorHealth | ConvertTo-Json -Compress)"
  Confirm-UserFiles $now.files
  Need (@(Get-InstalledProduct).Count -eq 1) "The update left $(@(Get-InstalledProduct).Count) registered products"
  @{ claim = $claim; planId = $receipt.planId }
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

function Get-LegacySession($Claim) {
  $ctxFile = "$root\state\service\host.context"
  if (Test-Path -LiteralPath $ctxFile) {
    $context = (Read-Shared $ctxFile).Trim()
    $null = $secrets.Add($context)
    return @{ ContentType = 'application/json'; TimeoutSec = 30; Headers = @{ 'x-pe-context' = $context; 'X-Pe-Runtime-Service' = 'host' } }
  }
  Connect-Host $Claim
}

function Invoke-LegacyAction($Claim, [string]$Key, $InputBody) {
  $as = Get-LegacySession $Claim
  $id = [guid]::NewGuid().ToString()
  $url = "http://127.0.0.1:$($Claim.port)"
  $body = @{ id = $id; key = $Key; target = @{ kind = 'host' }; input = $InputBody } | ConvertTo-Json -Depth 12 -Compress
  $row = Invoke-RestMethod "$url/actions" -Method Post @as -Body $body
  if ($row.state -eq 'running') {
    $readAs = @{ TimeoutSec = 15; Headers = $as.Headers }
    if ($as.WebSession) { $readAs['WebSession'] = $as.WebSession }
    $row = Wait-Until 30 "Action $Key settling" {
      $rows = @(Invoke-RestMethod "$url/actions?id=$id&wait=5000" @readAs)
      if ($rows.Count -and $rows[0].state -ne 'running') { $rows[0] }
    }
  }
  Need ($row.state -eq 'succeeded') "Action $Key ended $($row.state): $($row | ConvertTo-Json -Compress -Depth 8)"
  $row
}

function Invoke-LegacyCall($Claim, [string]$Key, $RequestBody = $null) {
  $as = Get-LegacySession $Claim
  $payload = if ($null -eq $RequestBody) { @{ key = $Key } } else { @{ key = $Key; request = $RequestBody } }
  Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/call" -Method Post @as -Body ($payload | ConvertTo-Json -Depth 10 -Compress)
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
  $context = (Read-Shared "$root\state\service\host.context").Trim()
  $null = $secrets.Add($context)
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
  Wait-Until 240 'The 0.7.54 update finishing' { $record = Read-Json $path; if ($record.state -ne 'running') { $record } }
}

function Save-LegacyUpdate([string]$Name, [string]$RequestId) {
  $target = New-Item -ItemType Directory -Force "$out/updates/$Name"
  Get-ChildItem "$oldSdk\sessions\updates" -Filter "$RequestId*" -ErrorAction SilentlyContinue | Copy-Item -Destination $target.FullName -Recurse -Force
}

# Resolves .lnk shortcut targets in a bounded child process so COM never blocks the main proof runspace.
function Read-ShortcutTargets([string[]]$Shortcuts) {
  if (!$Shortcuts -or !$Shortcuts.Count) { return @() }
  $listPath = "$work\shortcuts-$([guid]::NewGuid().ToString('N')).json"
  [IO.File]::WriteAllText($listPath, (@($Shortcuts) | ConvertTo-Json -Compress))
  $script = @"
`$ErrorActionPreference = 'Stop'
`$paths = @(Get-Content -LiteralPath '$($listPath.Replace("'", "''"))' -Raw | ConvertFrom-Json)
`$shell = New-Object -ComObject WScript.Shell
`$rows = @(`$paths | ForEach-Object { `$l = `$shell.CreateShortcut(`$_); [ordered]@{ path = `$_; target = `$l.TargetPath; arguments = `$l.Arguments } })
ConvertTo-Json -InputObject `$rows -Compress
"@
  try {
    $run = Invoke-Tool "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-NonInteractive', '-Command', $script) 15
    Need ($run.exitCode -eq 0 -and $run.stdout.Trim()) "Reading shortcuts exited $($run.exitCode): $($run.stderr)"
    @($run.stdout.Trim() | ConvertFrom-Json)
  } finally { Remove-Item -LiteralPath $listPath -Force -ErrorAction SilentlyContinue }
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

# Swaps the running Host for a stand-in that answers setup's request to close and then takes its time.
# The product's own launcher starts it, as it starts the real one, so setup has to work out what to start again.
function Start-SlowHost([string]$Launcher, [string]$Answer, [int]$Seconds) {
  Get-Process Pe.Host, Pe.Host.Tray, SlowHost -ErrorAction SilentlyContinue | Stop-Process -Force
  Wait-Until 30 'The real Host stopping' { !(Get-Process Pe.Host -ErrorAction SilentlyContinue) -and !(Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$root\*" }) } | Out-Null
  $exe = "$work\SlowHost.exe"
  if (!(Test-Path -LiteralPath $exe)) {
    Add-Type -OutputAssembly $exe -OutputType WindowsApplication -ReferencedAssemblies System.Core -TypeDefinition @"
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
public static class SlowHost {
  public static void Main(string[] args) {
    string root = Path.GetFullPath(args[0]).TrimEnd('\\').ToUpperInvariant();
    string name = "PeHostStop-" + BitConverter.ToString(SHA256.Create().ComputeHash(Encoding.Unicode.GetBytes(root))).Replace("-", "");
    while (true) {
      using (var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1)) {
        File.WriteAllText(args[3], "listening");
        pipe.WaitForConnection();
        var me = Process.GetCurrentProcess();
        bool ok = args[1] == "OK";
        var line = Encoding.UTF8.GetBytes((ok ? "OK " + me.Id + " " + me.StartTime.ToUniversalTime().Ticks : args[1]) + "\n");
        pipe.Write(line, 0, line.Length);
        pipe.WaitForPipeDrain();
        if (!ok) continue;
      }
      Thread.Sleep(int.Parse(args[2]) * 1000);
      return;
    }
  }
}
"@
  }
  $ready = "$work\slow-host-$([guid]::NewGuid().ToString('N')).txt"
  # FOOTGUN: The launcher leaves its job to start a command, and a CI runner's job refuses that. WMI starts the launcher outside it.
  $started = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = Join-Arguments @($Launcher, '--breakaway', $exe, $root, $Answer, "$Seconds", $ready) }
  Need ($started.ReturnValue -eq 0) "The stand-in Host's launcher did not start: $($started.ReturnValue)"
  Wait-Until 20 'The stand-in Host listening' { Test-Path -LiteralPath $ready } | Out-Null
}

# The MSI log in whichever encoding Windows Installer chose.
function Read-MsiLog([string]$Name) { [IO.File]::ReadAllText("$work\$Name.log") }

function Get-PublishedMsi($Release) {
  $msi = "$work\published-$($Release.version).msi"
  if (!(Test-Path -LiteralPath $msi)) {
    Invoke-WebRequest -Uri $Release.url -OutFile $msi -UseBasicParsing -TimeoutSec 180
  }
  $hash = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash
  Need ($hash -eq $Release.sha256) "Downloaded $($Release.version) MSI hash $hash != expected $($Release.sha256)"
  $msi
}

function Reset-CleanMachine {
  Get-Process SlowHost -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-InstalledProduct | ForEach-Object { $null = Invoke-Msi "/x $($_.PSChildName)" "reset-$($_.DisplayVersion)" }
  Get-Process Pe.Host, Pe.Host.Tray, Revit -ErrorAction SilentlyContinue | Stop-Process -Force
  Wait-Until 30 'Clearing machine before published install' {
    foreach ($path in $root, $product.sdkStateRoot, $oldSdk, $addins, $docsPe) {
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop }
    }
    $true
  } | Out-Null
}

function Install-AndSeedLegacy($Release, [string]$Tag) {
  Reset-CleanMachine
  $oldMsi = Get-PublishedMsi $Release
  $null = Invoke-Msi "/i `"$oldMsi`"" "install-$Tag"
  $claim = Wait-LegacyHost $Release.version
  $oldProcs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
  Need ($oldProcs.Count -eq 1 -and $oldProcs[0] -eq "$root\bin\host\Pe.Host.exe") "$($Release.version) Host processes: $($oldProcs -join ', ')"
  Need (Test-Path -LiteralPath "$root\state\service\host.json") "$($Release.version) missing state\service\host.json"

  $base = "http://127.0.0.1:$($claim.port)"
  $as = Get-LegacySession $claim
  $seededItems = [ordered]@{}
  $notSeeded = [Collections.Generic.List[string]]::new()

  try {
    $null = Invoke-RestMethod "$base/host/update/automatic" -Method Post @as -Body '{"enabled":false}'
    $seededItems['automaticOff'] = (Test-Path -LiteralPath "$root\state\host-update-automatic-off")
  } catch { $notSeeded.Add("automatic-update: $($_.Exception.Message)") }

  $pageHtml = "<!doctype html><title>Upgrade Proof $($Release.version)</title><p>Seeded in $($Release.version)</p>"
  $savedJson = "{`"seededIn`":`"$($Release.version)`",`"flowCfm`":525,`"notes`":`"real-user-state`"}"
  $pageKey = 'page:@upgrade-proof-pod/pages/upgrade-proof-page'

  try {
    $pubBody = @{ kind = 'page'; slug = 'upgrade-proof-page'; title = "Upgrade Proof $($Release.version)"; html = $pageHtml } | ConvertTo-Json -Compress
    $pub = Invoke-RestMethod "$base/pe/pages/publish" -Method Post @as -Body $pubBody
    Need ($pub.ok -and $pub.slug -eq 'upgrade-proof-page') "page.publish returned: $($pub | ConvertTo-Json -Compress)"
    $promoted = Invoke-LegacyAction $claim 'pod.promote' @{ page = 'upgrade-proof-page'; id = 'upgrade-proof-pod'; name = 'Upgrade Proof Pod' }
    Need ($promoted.result.key -eq $pageKey) "Unexpected promoted key: $($promoted.result.key)"
    $seededItems['pod'] = $true
  } catch { $notSeeded.Add("pod: $($_.Exception.Message)") }

  if ($seededItems['pod']) {
    try {
      $null = Invoke-LegacyAction $claim 'pod.member.write' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json'; content = $savedJson }
      $seededItems['savedValues'] = $true
    } catch { $notSeeded.Add("savedValues: $($_.Exception.Message)") }
  }

  try {
    $null = Invoke-LegacyAction $claim 'settings.tiers.write' @{ owner = 'toolbar'; tier = 'user'; path = @('ribbon'); value = $pageKey; expectedSha256 = $null }
    $seededItems['toolbarSetting'] = $true
  } catch { $notSeeded.Add("toolbarSetting: $($_.Exception.Message)") }

  $paths = [Collections.Generic.List[string]]::new()
  if ($seededItems['pod']) {
    $paths.Add("$docsPe\Pods\upgrade-proof-pod\pod.json")
    $paths.Add("$docsPe\Pods\upgrade-proof-pod\pages\upgrade-proof-page\index.html")
  }
  if ($seededItems['savedValues']) { $paths.Add("$docsPe\Pods\upgrade-proof-pod\data\saved-values.json") }
  if ($seededItems['toolbarSetting']) { $paths.Add("$docsPe\Settings\toolbar.json") }
  if ($seededItems['automaticOff']) { $paths.Add("$root\state\host-update-automatic-off") }

  $hashes = Get-SeededHashes $paths.ToArray()
  Need ($hashes.Count -gt 0 -and @($hashes | Where-Object { !$_.exists }).Count -eq 0) "Missing seeded files for $Tag`: $($hashes | ConvertTo-Json -Compress)"
  $record = [ordered]@{
    version = $Release.version
    host = Format-Claim $claim
    seededItems = $seededItems
    notSeeded = $notSeeded.ToArray()
    hashes = $hashes
    pageHtml = $pageHtml
    savedJson = $savedJson
    pageKey = $pageKey
    autostart = (Read-Profile).autostart
  }
  Save-Json $record "$out/seeded-$Tag.json"
  $record
}

function Confirm-UpgradedState($Seed, [string]$Tag, [switch]$TestAutostartAndShortcut) {
  $newClaim = Wait-Host $now.candidate.version '' 90
  Need ($newClaim.port -eq 5180) "Upgraded Host port $($newClaim.port) != 5180"
  $mcpFind = Invoke-McpFind $newClaim
  Need ($mcpFind.commit -eq $now.candidate.sourceRevision) "Upgraded Host commit $($mcpFind.commit) != $($now.candidate.sourceRevision)"

  $hostProcs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
  Need ($hostProcs.Count -eq 1 -and $hostProcs[0] -eq "$root\apps\host\Pe.Host.exe") "Expected 1 new Host, found: $($hostProcs -join ', ')"
  Need (!(Test-Path -LiteralPath "$root\bin\host\Pe.Host.exe")) 'Old bin\host\Pe.Host.exe was left behind'
  Need (@(Get-InstalledProduct).Count -eq 1) "Upgrade left $(@(Get-InstalledProduct).Count) registered products"

  $profile = Read-Profile
  $shortcuts = Read-ShortcutTargets $profile.shortcuts
  Need ($profile.path -eq 1) "Expected 1 shims PATH entry, found $($profile.path)"
  Need ($profile.autostart -eq "`"$root\apps\host\Pe.Host.exe`"") "Autostart points to: $($profile.autostart)"
  Need ($shortcuts.Count -ge 1 -and @($shortcuts | Where-Object { $_.target -ne "$root\apps\host\Pe.Host.exe" }).Count -eq 0) "Shortcuts point to: $($shortcuts | ConvertTo-Json -Compress)"

  $addinFiles = @(Get-ChildItem $addins -Recurse -File -Filter '*.addin' -ErrorAction SilentlyContinue | ForEach-Object {
      [ordered]@{ rel = $_.FullName.Substring($addins.Length + 1); text = (Get-Content -LiteralPath $_.FullName -Raw) }
    })
  $staleAddins = @($addinFiles | Where-Object { $_.rel -match '(^|\\)(Pe\.App\.addin|!!Pe\.Revit\.Sdk\.Bootstrap\.addin|Pe\.Revit\.Bridge\.addin)$' })
  Need (!$staleAddins.Count) "Stale old add-in manifests remain: $($staleAddins.rel -join ', ')"
  foreach ($year in @((Read-Json "$root\product.install.json").years)) {
    $path = "$addins\$year\PeTools.addin"
    Need (Test-Path -LiteralPath $path) "Missing $year\PeTools.addin"
    $actualHash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    Need ($actualHash -eq $now.expected["Addins/$year/PeTools.addin"]) "$year\PeTools.addin differs from MSI"
    $m = @($addinFiles | Where-Object { $_.rel -eq "$year\PeTools.addin" })[0]
    Need ($m.text -match '<Assembly>([^<]+)</Assembly>') "$year\PeTools.addin has no Assembly element"
    $resolvedAsm = [IO.Path]::GetFullPath((Join-Path "$addins\$year" $Matches[1].Trim()))
    Need ($resolvedAsm -ieq "$root\addins\Pe.App\$year\Pe.App.dll") "$year\PeTools.addin resolves to $resolvedAsm"
  }

  $autostartRestart = $null
  $shortcutRestart = $null
  if ($TestAutostartAndShortcut) {
    Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue | Stop-Process -Force
    $null = Wait-Until 20 'Host stopping before autostart check' { !@(Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue).Count }
    $autoExe = $profile.autostart.Trim('"')
    Start-Process -FilePath $autoExe
    $afterAuto = Wait-Host $now.candidate.version $newClaim.instanceId 90
    $autostartRestart = Format-Claim $afterAuto

    Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue | Stop-Process -Force
    $null = Wait-Until 20 'Host stopping before shortcut check' { !@(Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue).Count }
    Start-Process $profile.shortcuts[0]
    $afterShortcut = Wait-Host $now.candidate.version $afterAuto.instanceId 90
    $trayShown = Wait-Until 60 'Tray window appearing from shortcut' {
      $trays = @(Get-Process Pe.Host.Tray -ErrorAction Stop).Id
      [PeWindows]::Find('Pe.Tools', $true) | Where-Object { $_.Pid -in $trays } | Select-Object -First 1
    }
    $shortcutRestart = [ordered]@{ host = Format-Claim $afterShortcut; trayPid = $trayShown.Pid }
    $newClaim = $afterShortcut
  }

  Confirm-SeededHashes $Seed.hashes
  $readback = [ordered]@{}
  if ($Seed.seededItems['pod']) {
    $pods = Invoke-HostCall $newClaim 'pod.list'
    Need (@($pods.pods | Where-Object id -eq 'upgrade-proof-pod').Count -eq 1) '0.7.55 pod.list missing seeded pod'
    $pageMember = Invoke-HostCall $newClaim 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'pages/upgrade-proof-page/index.html' }
    Need ($pageMember.content -eq $Seed.pageHtml) "0.7.55 page HTML mismatch: $($pageMember.content)"
    $readback['pod'] = 'upgrade-proof-pod'
  }
  if ($Seed.seededItems['savedValues']) {
    $member = Invoke-HostCall $newClaim 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json' }
    Need ($member.content -eq $Seed.savedJson) "0.7.55 saved-values mismatch: $($member.content)"
    $readback['savedValues'] = $member.sha256
  }
  if ($Seed.seededItems['toolbarSetting']) {
    $tiers = Invoke-HostCall $newClaim 'settings.tiers.read' @{ owner = 'toolbar' }
    $userTier = @($tiers.tiers | Where-Object tier -eq 'user')[0]
    Need ($userTier.json.ribbon -eq $Seed.pageKey) "0.7.55 toolbar setting mismatch: $($tiers | ConvertTo-Json -Compress -Depth 6)"
    $readback['toolbarRibbon'] = $userTier.json.ribbon
  }
  if ($Seed.seededItems['automaticOff']) {
    $as = Connect-Host $newClaim
    $upd = Invoke-RestMethod "http://127.0.0.1:$($newClaim.port)/host/update" @as
    Need ($upd.automatic -eq $false) "0.7.55 automatic update setting lost: automatic=$($upd.automatic)"
    $readback['automatic'] = $upd.automatic
  }

  $summary = [ordered]@{
    fromVersion = $Seed.version
    host = Format-Claim $newClaim
    commit = $mcpFind.commit
    hostCount = @(Get-Process Pe.Host -ErrorAction SilentlyContinue).Count
    shortcuts = $shortcuts
    autostartRestart = $autostartRestart
    shortcutRestart = $shortcutRestart
    readback = $readback
    notSeeded = $Seed.notSeeded
  }
  Save-Json $summary "$out/upgrade-verified-$Tag.json"
  $summary
}

# Each part starts from a clean machine, so CI runs them on separate ones. Without -Part they run one after another.
function Part([string]$Name, [scriptblock]$Body) { if (!$Part -or $Part -eq $Name) { . $Body } }

try {
  Phase 'candidate identity' @() {
    $now.candidate = Read-Candidate $Candidate
    $parts = [version]($now.candidate.version -replace '-.*')
    $now.later = "$($parts.Major).$($parts.Minor).$($parts.Build + 1)"; 1..4 | ForEach-Object { $now["v$_"] = "$($parts.Major).$($parts.Minor).$($parts.Build + $_)" }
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
    New-LaterMsi $now.candidate.msi $now.manifest $now.later "$work\failing.msi" -Failing
  }

  Part 'candidate' {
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
      $payload = Invoke-McpFind $now.claim
      @{ instanceId = $payload.machine.host.instanceId; sessions = $payload.machine.sessions.Count; commit = $payload.commit }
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

    Phase 'the release command makes a key and publishes nothing with it yet' @('later releases built', 'installer started the host') {
      $now.firm = "$work\firm"; $now.feed = "$($now.firm)\Releases"; $now.keys = "$work\release-keys.json"
      $null = New-Item -ItemType Directory -Force $now.firm
      [IO.File]::WriteAllText($now.keys, '{"certificates":[]}')
      $as = Connect-Host $now.claim
      $null = Invoke-RestMethod "http://127.0.0.1:$($now.claim.port)/host/update/automatic" -Method Post @as -Body '{"enabled":false}'
      $keyless = Get-Problem $now.claim
      Need ($keyless -match 'built without a release key') "Without a key the Host says: $keyless"
      $floor = (Read-Json "$root\apps\host\release-keys.json").trustedGenerationFloor
      Need ($floor -gt [DateTimeOffset]::UtcNow.AddDays(-2).ToUnixTimeSeconds()) "The build shipped the floor $floor, which is not its build time"
      $withoutKey = New-KeyedCandidate $now.v1 $now.keys
      $made = Invoke-Publisher @('-Candidate', $withoutKey, '-Feed', $now.feed) 1
      $now.keyA = @(Get-TrustedThumbprints)[0]
      Need ($made -match 'BACK IT UP NOW' -and $made -match 'it was not published' -and $now.keyA) "First use said: $made"
      $refused = Invoke-Publisher @('-Candidate', $withoutKey, '-Feed', $now.feed) 1
      Need ($refused -match 'carries no release key') "A build without a key got: $refused"

      $now.candidate1 = New-KeyedCandidate $now.v1 (Save-ShippedKeys 'keys-1.json')
      $password = ConvertTo-SecureString ([guid]::NewGuid().ToString()) -AsPlainText -Force
      $null = Export-PfxCertificate -Cert "Cert:\CurrentUser\My\$($now.keyA)" -FilePath "$work\backup.pfx" -Password $password
      Remove-ReleaseKey $now.keyA
      $lost = Invoke-Publisher @('-Candidate', $now.candidate1, '-Feed', $now.feed) 1
      Need ($lost -match 'holds none of the release keys') "With the key gone the command said: $lost"
      $null = Import-PfxCertificate -FilePath "$work\backup.pfx" -CertStoreLocation Cert:\CurrentUser\My -Exportable -Password $password
      Remove-Item "$work\backup.pfx"
      $early = Invoke-Publisher @('-Candidate', (New-KeyedCandidate $now.v2 (Save-ShippedKeys 'keys-early.json' 4102444800)), '-Feed', $now.feed) 1
      Need ($early -match 'STALE_SELECTION_GENERATION') "A release older than the floor its own copies carry got: $early"
      Need (!(Test-Path $now.feed)) 'A refused release reached the feed'
      @{ keyless = $keyless; made = $made; withoutKey = $refused; lost = $lost }
    }

    Phase 'an unsigned copy with a pinned key is offered the next unsigned release' @('the release command makes a key and publishes nothing with it yet') {
      $null = Invoke-Msi "/i `"$($now.candidate1)\Pe.Tools-$($now.v1).msi`"" 'hand-install-pinned'
      $now.claim = Wait-Host $now.v1 $now.claim.instanceId
      $missing = Get-Problem $now.claim
      Need ($missing -match 'Start Google Drive and sign in') "Without a Drive the Host says: $missing"
      Set-FirmFolder $now.claim $now.firm
      $empty = Get-Problem $now.claim
      Need ($empty -match 'No Pe.Tools release is published') "With an empty firm folder the Host says: $empty"

      $null = Invoke-Publisher @('-NewKey')
      $null = Invoke-Publisher @('-Retire', $now.keyA)
      $trusted = @(Get-TrustedThumbprints); $now.keyB = $trusted[0]
      Need ($trusted.Count -eq 1 -and $now.keyB -ne $now.keyA) "After replacing the key the file trusts: $($trusted -join ', ')"
      $null = Invoke-Publisher @('-Candidate', (New-KeyedCandidate $now.v2 (Save-ShippedKeys 'keys-2.json')), '-Feed', $now.feed)
      Need (!(Get-ChildItem $now.feed -Recurse -Filter '*.part')) 'The publisher left partial files'

      $installedKeys = "$root\apps\host\release-keys.json"
      Move-Item $installedKeys "$work\installed-keys.json"
      $raised = Read-Json "$work\installed-keys.json"; $raised.trustedGenerationFloor = 4102444800
      [IO.File]::WriteAllText($installedKeys, ($raised | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
      $tooOld = Get-Problem $now.claim
      Need ($tooOld -match 'STALE_SELECTION_GENERATION') "A list older than the build's floor got: $tooOld"
      Move-Item "$work\installed-keys.json" $installedKeys -Force
      $offer = Get-Offer $now.claim $now.v2
      @{ missing = $missing; empty = $empty; tooOld = $tooOld; feed = @(Get-ChildItem $now.feed -Recurse -File | ForEach-Object FullName); planId = $offer.check.planId }
    }

    Phase 'a tampered installer, a tampered list and an impostor key are refused' @('an unsigned copy with a pinned key is offered the next unsigned release') {
      $mark = Get-InstallMark
      $list = "$($now.feed)\releases.json"; $installer = "$($now.feed)\versions\$($now.v2)\Pe.Tools-$($now.v2).msi"
      $planId = (Get-Offer $now.claim $now.v2).check.planId
      Edit-LastByte $installer
      $answer = Request-Update $now.claim $planId
      Need (!$answer.accepted -and $answer.outcome.errorCode -eq 'SHA256_MISMATCH') "A tampered installer got: $($answer | ConvertTo-Json -Compress -Depth 6)"
      Edit-LastByte $installer
      $text = [IO.File]::ReadAllText($list)
      [IO.File]::WriteAllText($list, $text.Replace($now.v2, $now.v3))
      $tampered = Get-Problem $now.claim
      Need ($tampered -match 'CMS_SIGNATURE_INVALID') "A tampered list got: $tampered"
      $unreadable = Invoke-Publisher @('-Candidate', "$work\candidate-$($now.v2)", '-Feed', $now.feed) 1
      Need ($unreadable -match 'does not match its signature') "Publishing over a tampered list got: $unreadable"
      $impostor = (New-SelfSignedCertificate -Type Custom -Subject 'CN=Pe.Tools release key' -KeyUsage DigitalSignature -CertStoreLocation Cert:\CurrentUser\My).Thumbprint
      try {
        $good = [IO.File]::ReadAllBytes("$list.p7s")
        Write-ListSignature $impostor
        $untrusted = Get-Problem $now.claim
        Need ($untrusted -match 'RELEASE_SIGNER_UNTRUSTED') "A list signed by another key of the same name got: $untrusted"
      } finally { Remove-ReleaseKey $impostor }
      [IO.File]::WriteAllText($list, $text); [IO.File]::WriteAllBytes("$list.p7s", $good)
      Rename-Item $installer 'late.msi'
      $late = Get-Problem $now.claim
      Need ($late -match 'not finished syncing its installer') "A missing installer got: $late"
      Rename-Item "$(Split-Path $installer)\late.msi" (Split-Path $installer -Leaf)
      Need ((Get-InstallMark) -eq $mark) 'A refused release changed the installation'
      @{ installer = $answer.error; list = $tampered; impostor = $untrusted; late = $late }
    }

    Phase 'the host updates itself and moves to the replacement key' @('a tampered installer, a tampered list and an impostor key are refused') {
      $updated = Update-ThroughHost $now.v1 $now.v2
      $signature = [IO.File]::ReadAllBytes("$($now.feed)\releases.json.p7s")
      Write-ListSignature $now.keyA
      $oldKey = Get-Problem $updated.claim
      Need ($oldKey -match 'RELEASE_SIGNER_UNTRUSTED') "A list signed only by the replaced key got: $oldKey"
      [IO.File]::WriteAllBytes("$($now.feed)\releases.json.p7s", $signature)
      @{ host = Format-Claim $updated.claim; oldKey = $oldKey }
    }

    Phase 'the host moves to a certificate another authority issued, and refuses a replayed list' @('the host updates itself and moves to the replacement key') {
      $authority = New-SelfSignedCertificate -Type Custom -Subject 'CN=Throwaway authority' -KeyUsage CertSign -TextExtension '2.5.29.19={critical}{text}ca=1' -CertStoreLocation Cert:\CurrentUser\My
      $null = $now.certificates.Add($authority.Thumbprint)
      $bought = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Throwaway firm' -Signer $authority -CertStoreLocation Cert:\CurrentUser\My
      $null = $now.certificates.Add($bought.Thumbprint)
      $null = Invoke-Publisher @('-AddKey', $bought.Thumbprint)
      $null = Invoke-Publisher @('-Retire', $now.keyB)
      Need ("$(Get-TrustedThumbprints)" -eq $bought.Thumbprint) "The key file trusts: $(Get-TrustedThumbprints)"
      $shipped = Save-ShippedKeys 'keys-3.json'
      $third = New-KeyedCandidate $now.v3 $shipped $bought
      Remove-ReleaseKey $now.keyA
      $stranded = Invoke-Publisher @('-Candidate', $third, '-Feed', $now.feed) 1
      Need ($stranded -match 'which this computer does not hold') "Dropping a key silently got: $stranded"
      $null = Invoke-Publisher @('-Candidate', $third, '-Feed', $now.feed, '-Retire', $now.keyA)
      $updated = Update-ThroughHost $now.v2 $now.v3

      $old = New-Item -ItemType Directory "$work\old-list"
      Copy-Item "$($now.feed)\releases.json*" $old.FullName
      $null = Invoke-Publisher @('-Candidate', (New-KeyedCandidate $now.v4 $shipped $bought), '-Feed', $now.feed, '-Retire', $now.keyB)
      $null = Invoke-Publisher @('-Candidate', "$work\candidate-$($now.v4)", '-Feed', $now.feed)
      $signature = [Security.Cryptography.Pkcs.SignedCms]::new(); $signature.Decode([IO.File]::ReadAllBytes("$($now.feed)\releases.json.p7s"))
      Need ("$($signature.SignerInfos | ForEach-Object { $_.Certificate.Thumbprint })" -eq $bought.Thumbprint) 'The last release is not signed by the new certificate alone'
      $next = Get-Offer $updated.claim $now.v4
      Need ($next.phase -ne 'succeeded' -and $next.check.planId -ne $updated.planId) "The finished update hides the next offer: $($next | ConvertTo-Json -Compress -Depth 6)"
      Copy-Item "$($old.FullName)\*" $now.feed -Force
      $replayed = Get-Problem $updated.claim
      Need ($replayed -match 'STALE_SELECTION_GENERATION') "A replayed list got: $replayed"
      @{ host = Format-Claim $updated.claim; stranded = $stranded; replayed = $replayed }
    }

    Phase 'uninstall leaves only user data' @('clean install') {
      Uninstall-Product $now.footprint $now.files
    }

  }

  Part 'legacy' {
    Phase '0.7.54 clean install and state seeded' @('later releases built') {
      $now.seed054 = Install-AndSeedLegacy $published054 '0.7.54'
      Need (!$now.seed054.notSeeded.Count) "0.7.54 seeding missed: $($now.seed054.notSeeded -join '; ')"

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
      @{ host = $now.seed054.host; seededFiles = $now.seed054.hashes.Count; serverPort = $now.port }
    }

    Phase '0.7.54 refuses update with bad hash' @('0.7.54 clean install and state seeded') {
      $before = Read-Json "$root\state\service\host.json"
      if ($before.token) { $null = $secrets.Add($before.token) }
      $wrongHash = (Get-FileHash -LiteralPath $now.servedFailing -Algorithm SHA256).Hash
      $reqId = Request-LegacyUpdate (New-LegacyUpdatePlan '0.7.54' $now.candidate.version $now.servedCandidate $wrongHash)
      $record = Wait-LegacyUpdate $reqId
      Save-LegacyUpdate '0.7.54-bad-hash' $reqId
      Need ($record.state -eq 'failed' -and $record.code -eq 'update.download-failed') "Bad-hash record: $($record | ConvertTo-Json -Compress -Depth 6)"
      Need (!$record.installer -and !(Test-Path "$oldSdk\sessions\updates\$reqId.progress.json.msi.log")) 'An installer ran on a tampered download'
      $after = Wait-LegacyHost '0.7.54' '' 30
      Need ($after.instanceId -eq $before.instanceId) "0.7.54 instance changed on bad hash: $($before.instanceId) -> $($after.instanceId)"
      Confirm-SeededHashes $now.seed054.hashes
      @{ state = $record.state; code = $record.code; host = Format-Claim $after }
    }

    Phase '0.7.54 survives failing installer rollback' @('0.7.54 clean install and state seeded') {
      $before = Read-Json "$root\state\service\host.json"
      if ($before.token) { $null = $secrets.Add($before.token) }
      $failHash = (Get-FileHash -LiteralPath $now.servedFailing -Algorithm SHA256).Hash
      $reqId = Request-LegacyUpdate (New-LegacyUpdatePlan '0.7.54' $now.later $now.servedFailing $failHash)
      $record = Wait-LegacyUpdate $reqId
      Save-LegacyUpdate '0.7.54-failing-msi' $reqId
      $msiLog = "$oldSdk\sessions\updates\$reqId.progress.json.msi.log"
      Need (Test-Path -LiteralPath $msiLog) "Missing failing-MSI log: $msiLog"
      Confirm-ReachedFailure $msiLog
      Need ($record.state -eq 'failed' -and $record.exitCode -eq 1603) "Failing-MSI record: $($record | ConvertTo-Json -Compress -Depth 6)"
      $after = Wait-LegacyHost '0.7.54' '' 90
      $procs = @(Get-Process Pe.Host -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
      Need ($procs.Count -eq 1 -and $procs[0] -eq "$root\bin\host\Pe.Host.exe") "Host processes after rollback: $($procs -join ', ')"
      Need (@(Get-InstalledProduct).Count -eq 1) "Rollback left $(@(Get-InstalledProduct).Count) registered products"
      Confirm-SeededHashes $now.seed054.hashes
      $memberAfterFail = Invoke-LegacyCall $after 'pod.member.read' @{ pod = 'upgrade-proof-pod'; path = 'data/saved-values.json' }
      Need ($memberAfterFail.content -eq $now.seed054.savedJson) 'User state unreadable after rollback'
      @{ state = $record.state; exitCode = $record.exitCode; host = Format-Claim $after }
    }

    Phase '0.7.54 hand upgrade to candidate' @('later releases built') {
      $seed = Install-AndSeedLegacy $published054 '0.7.54-hand'
      Need (!$seed.notSeeded.Count) "0.7.54 hand-upgrade seeding missed: $($seed.notSeeded -join '; ')"
      $null = [PeWindows]::DrainEvents()
      $null = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'hand-upgrade-from-0.7.54'
      Confirm-UpgradedState $seed '0.7.54-hand' -TestAutostartAndShortcut
    }

    Phase '0.7.42 hand upgrade to candidate' @('later releases built') {
      $seed = Install-AndSeedLegacy $published042 '0.7.42-hand'
      $null = [PeWindows]::DrainEvents()
      $null = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'hand-upgrade-from-0.7.42'
      # 0.7.42's own uninstall custom action (PeStop_0315690A85B9952E5CEA478C) opens one powershell.exe window under msiexec during RemoveExistingProducts.
      $duringUpgrade = @([PeWindows]::DrainEvents() | Where-Object { Test-ProductWindow $_.Ancestry })
      $fromCandidate = @($duringUpgrade | Where-Object { @($_.Ancestry | Where-Object { $_.Executable -like "$root\*" }).Count -gt 0 })
      Need (!$fromCandidate.Count) "Candidate opened console window during 0.7.42 upgrade: $(@($fromCandidate | ForEach-Object { $_.Window.Title }) -join ', ')"
      $verified = Confirm-UpgradedState $seed '0.7.42-hand' -TestAutostartAndShortcut
      $verified['old042UninstallConsoleWindows'] = $duringUpgrade.Count
      $verified
    }

  }

  Part 'interrupted' {
    Phase 'setup that fails after a slow Host closed starts the old version again' @('later releases built') {
      $seed = Install-AndSeedLegacy $published054 '0.7.54-slow-host'
      Start-SlowHost "$root\bin\host\Pe.Host.exe" 'OK' 15
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $null = Invoke-Msi "/i `"$work\failing.msi`"" 'slow-host-failing-update' 1603
      Confirm-ReachedFailure "$work\slow-host-failing-update.log"
      Need ($watch.Elapsed.TotalSeconds -ge 15) "Setup did not wait for the slow Host: $($watch.Elapsed.TotalSeconds) s"
      $claim = Wait-LegacyHost '0.7.54' $seed.host.instanceId
      Need (@(Get-InstalledProduct).Count -eq 1 -and (Get-InstalledProduct).DisplayVersion -eq '0.7.54') 'The rollback did not leave 0.7.54 installed'
      Confirm-SeededHashes $seed.hashes
      @{ seconds = [int]$watch.Elapsed.TotalSeconds; host = Format-Claim $claim }
    }

    Phase 'a busy Host and one that never finishes closing are refused in plain words' @('setup that fails after a slow Host closed starts the old version again') {
      $before = Read-Json "$root\state\service\host.json"
      Start-SlowHost "$root\bin\host\Pe.Host.exe" 'BUSY:saving a model' 0
      $null = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'busy-host' 1603
      Need (@(Get-Process SlowHost -ErrorAction SilentlyContinue).Count -eq 1) 'Setup closed a Host that said it was busy'
      Start-SlowHost "$root\bin\host\Pe.Host.exe" 'OK' 110
      $null = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'stuck-host' 1603
      $claim = Wait-LegacyHost '0.7.54' $before.instanceId
      $said = @{}
      foreach ($case in @{ 'busy-host' = 'Pe.Tools is busy and asked setup to wait: saving a model. Nothing was installed.'; 'stuck-host' = 'Pe.Tools agreed to close but was still running after 90 seconds. Nothing was installed.' }.GetEnumerator()) {
        $log = Read-MsiLog $case.Key
        Need ($log.Contains($case.Value) -and $log -notmatch 'Error 1722') "The $($case.Key) log does not give the plain reason, or still gives error 1722"
        $said[$case.Key] = @($log -split "`r?`n" | Where-Object { $_.Contains($case.Value) })[0]
      }
      @{ said = $said; host = Format-Claim $claim }
    }

    Phase 'a Host that takes 15 seconds to close does not stop an upgrade' @('a busy Host and one that never finishes closing are refused in plain words') {
      Start-SlowHost "$root\bin\host\Pe.Host.exe" 'OK' 15
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $null = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'slow-host-upgrade'
      Need ($watch.Elapsed.TotalSeconds -ge 15) "Setup did not wait for the slow Host: $($watch.Elapsed.TotalSeconds) s"
      $claim = Wait-Host $now.candidate.version
      Need (!(Test-Path 'HKCU:\Software\Positive Energy\Pe.Tools Setup')) 'Setup left its notes in the registry'
      @{ seconds = [int]$watch.Elapsed.TotalSeconds; host = Format-Claim $claim }
    }

    Phase '0.7.54 hand upgrade with Revit open blocked cleanly' @('later releases built') {
      $seed = Install-AndSeedLegacy $published054 '0.7.54-revit-open'
      Need (!$seed.notSeeded.Count) "0.7.54 revit-open seeding missed: $($seed.notSeeded -join '; ')"
      $oldAddinDll = "$addins\2026\Pe.App\Pe.App.dll"
      Need (Test-Path -LiteralPath $oldAddinDll) "0.7.54 Pe.App.dll not found at $oldAddinDll"
      $readPending = {
        @((Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations | Where-Object { $_ })
      }
      $pendingBefore = & $readPending
      $null = [PeWindows]::DrainEvents()

      $obs = [ordered]@{ oldAddinDll = $oldAddinDll; pendingBefore = $pendingBefore }

      Invoke-WithRevitStandIn $oldAddinDll {
        $standIn = @(Get-Process Revit -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$work\Revit.exe" })[0]
        Need ($null -ne $standIn) 'Stand-in Revit.exe not found'
        $obs['standInPidBefore'] = $standIn.Id

        $res = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'hand-upgrade-0.7.54-revit-open' @(1603)
        $obs['msiExitCode'] = $res.exitCode
        $stillUp = Get-Process -Id $standIn.Id -ErrorAction SilentlyContinue
        $obs['standInSurvived'] = ($null -ne $stillUp -and !$stillUp.HasExited)
        Need $obs['standInSurvived'] 'Stand-in Revit exited during blocked 0.7.54 upgrade'

        $oldClaim = Wait-LegacyHost '0.7.54' '' 30
        Need ($oldClaim.instanceId -eq $seed.host.instanceId -and $oldClaim.pid -eq $seed.host.pid) "0.7.54 Host changed during blocked upgrade: $($seed.host.instanceId)/$($seed.host.pid) -> $($oldClaim.instanceId)/$($oldClaim.pid)"
        Confirm-SeededHashes $seed.hashes
        Need (!(Test-Path -LiteralPath "$root\apps\host\Pe.Host.exe") -and !(Test-Path -LiteralPath "$addins\2026\PeTools.addin")) 'Blocked 0.7.54 upgrade left 0.7.55 files behind'
        $products = @(Get-InstalledProduct)
        Need ($products.Count -eq 1 -and $products[0].DisplayVersion -eq '0.7.54') "Unexpected products after blocked 0.7.54 upgrade: $(@($products.DisplayVersion) -join ', ')"
        $obs['legacyHost'] = Format-Claim $oldClaim
      }

      $pendingAfter = & $readPending
      $newPending = @($pendingAfter | Where-Object { $_ -notin $pendingBefore })
      Need (!$newPending.Count) "Blocked 0.7.54 upgrade added pending-reboot entries: $($newPending -join '; ')"
      $obs['pendingAdded'] = $newPending
      Save-Json $obs "$out/revit-open-0.7.54-upgrade.json"
      [ordered]@{ msiExitCode = $obs.msiExitCode; standInSurvived = $obs.standInSurvived; host = $obs.legacyHost; pendingAdded = 0 }
    }

    Phase '0.7.42 hand upgrade with Revit open blocked then second run repairs' @('later releases built') {
      $seed = Install-AndSeedLegacy $published042 '0.7.42-revit-open'
      $dlls = @(Get-ChildItem "$addins\2026" -Filter '*.addin' -File -ErrorAction SilentlyContinue | ForEach-Object {
          $txt = Get-Content -LiteralPath $_.FullName -Raw
          if ($txt -match '<Assembly>([^<]+)</Assembly>') {
            [IO.Path]::GetFullPath((Join-Path "$addins\2026" $Matches[1].Trim()))
          }
        } | Sort-Object -Unique)
      Need ($dlls.Count -ge 1 -and @($dlls | Where-Object { !(Test-Path -LiteralPath $_) }).Count -eq 0) "0.7.42 Revit 2026 add-in DLLs missing: $($dlls -join ', ')"

      $readPending = {
        @((Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations | Where-Object { $_ })
      }
      $pendingBefore = & $readPending
      $null = [PeWindows]::DrainEvents()

      $multiStandIn = "$work\revit042\Revit.exe"
      $null = New-Item -ItemType Directory -Force (Split-Path $multiStandIn)
      if (!(Test-Path -LiteralPath $multiStandIn)) {
        Add-Type -OutputAssembly $multiStandIn -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading;
public static class RevitMulti {
  public static void Main(string[] args) {
    var held = new List<FileStream>();
    foreach (var path in args) {
      try { Assembly.LoadFrom(path); } catch { }
      try { held.Add(new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)); } catch { }
    }
    Thread.Sleep(Timeout.Infinite);
    GC.KeepAlive(held);
  }
}
'@
      }

      $obs = [ordered]@{ lockedDlls = $dlls; pendingBefore = $pendingBefore }
      $revit = Start-Process $multiStandIn -ArgumentList (Join-Arguments $dlls) -PassThru
      try {
        $null = Wait-Until 15 'Stand-in Revit locking 0.7.42 add-in DLLs' {
          Need (!$revit.HasExited) 'Stand-in Revit exited'
          $unlocked = @($dlls | Where-Object {
              try { [IO.File]::Open($_, 'Open', 'ReadWrite', 'None').Dispose(); $true } catch [IO.IOException], [UnauthorizedAccessException] { $false }
            })
          !$unlocked.Count
        }
        $obs['standInPidBefore'] = $revit.Id

        $res = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'hand-upgrade-0.7.42-revit-open' @(1603)
        $obs['msiExitCode'] = $res.exitCode
        $stillUp = Get-Process -Id $revit.Id -ErrorAction SilentlyContinue
        $obs['standInSurvived'] = ($null -ne $stillUp -and !$stillUp.HasExited)
        Need $obs['standInSurvived'] 'Stand-in Revit exited during blocked 0.7.42 upgrade'

        $oldClaim = Wait-LegacyHost '0.7.42' '' 30
        Need ($oldClaim.instanceId -eq $seed.host.instanceId -and $oldClaim.pid -eq $seed.host.pid) "0.7.42 Host changed during blocked upgrade: $($seed.host.instanceId)/$($seed.host.pid) -> $($oldClaim.instanceId)/$($oldClaim.pid)"
        Confirm-SeededHashes $seed.hashes
        Need (!(Test-Path -LiteralPath "$root\apps\host\Pe.Host.exe") -and !(Test-Path -LiteralPath "$addins\2026\PeTools.addin")) 'Blocked 0.7.42 upgrade left 0.7.55 files behind'
        $products = @(Get-InstalledProduct)
        Need ($products.Count -eq 1 -and $products[0].DisplayVersion -eq '0.7.42') "Unexpected products after blocked 0.7.42 upgrade: $(@($products.DisplayVersion) -join ', ')"
        $pendingOpen = @(& $readPending | Where-Object { $_ -notin $pendingBefore })
        Need (!$pendingOpen.Count) "Blocked 0.7.42 upgrade added pending-reboot entries: $($pendingOpen -join '; ')"
        $obs['legacyHost'] = Format-Claim $oldClaim
      } finally {
        Stop-Process -Id $revit.Id -Force -ErrorAction SilentlyContinue
        $null = Wait-Until 15 'Stand-in Revit stopping' { !(Get-Process -Id $revit.Id -ErrorAction SilentlyContinue) }
      }

      $null = [PeWindows]::DrainEvents()
      $res2 = Invoke-Msi "/i `"$($now.candidate.msi)`"" 'hand-upgrade-0.7.42-revit-open-second-run' @(0, 3010)
      $duringUpgrade2 = @([PeWindows]::DrainEvents() | Where-Object { Test-ProductWindow $_.Ancestry })
      $fromCandidate2 = @($duringUpgrade2 | Where-Object { @($_.Ancestry | Where-Object { $_.Executable -like "$root\*" }).Count -gt 0 })
      Need (!$fromCandidate2.Count) "Candidate opened console window during second 0.7.42 upgrade: $(@($fromCandidate2 | ForEach-Object { $_.Window.Title }) -join ', ')"
      $obs['secondRunExitCode'] = $res2.exitCode
      $verified2 = Confirm-UpgradedState $seed '0.7.42-revit-open-second-run'
      $allAddinFilesAfter2 = @(Get-ChildItem $addins -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName.Substring($addins.Length + 1) } | Sort-Object)
      $oldLeftAfter2 = @($allAddinFilesAfter2 | Where-Object { $_ -notlike '*.addin' })
      Need (!$oldLeftAfter2.Count) "Old 0.7.42 add-in files left after second run: $($oldLeftAfter2 | Select-Object -First 5)"
      $pendingFinal = @(& $readPending | Where-Object { $_ -notin $pendingBefore })
      Need (!$pendingFinal.Count) "Pending-reboot entries left after second run: $($pendingFinal -join '; ')"
      $obs['afterSecondRun'] = $verified2
      $obs['pendingAdded'] = $pendingFinal
      Save-Json $obs "$out/revit-open-0.7.42-upgrade.json"
      [ordered]@{
        firstExitCode = $obs.msiExitCode
        standInSurvived = $obs.standInSurvived
        secondExitCode = $obs.secondRunExitCode
        host = $verified2.host
        oldFilesAfterSecond = 0
        pendingAdded = 0
      }
    }
  }
} finally {
  foreach ($thumbprint in $now.certificates) { Remove-ReleaseKey $thumbprint }
  if ($now.server) { Stop-Process -Id $now.server -Force -ErrorAction SilentlyContinue }
}

Complete-InstallerProof
