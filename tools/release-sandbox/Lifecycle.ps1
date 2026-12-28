# Drives a throwaway Windows machine through everything the v2 Pe.Tools installer does without Revit.
# It replaces the machine's Pe.Tools install, so it refuses to run outside CI and Windows Sandbox.
# Windows PowerShell 5.1, because that is what a clean Windows has.
param(
  [Parameter(Mandatory)][string]$CandidateDirectory,
  [string]$ReleaseDirectory = '',
  [Parameter(Mandatory)][string]$Output
)
if (!$env:CI -and $env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Lifecycle.ps1 installs and uninstalls Pe.Tools. Use sandbox.py on a real machine.' }
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$out = (New-Item -ItemType Directory -Force $Output).FullName
$work = (New-Item -ItemType Directory -Force "$env:SystemDrive\pe-proof").FullName
$local = $env:LOCALAPPDATA; $roaming = $env:APPDATA
$root = "$local\Positive Energy\Pe.Tools"
$addins = "$roaming\Autodesk\Revit\Addins"
$sdk = "$local\Pe.Revit.Sdk"
$phases = [Collections.Generic.List[object]]::new()
$windows = [Collections.Generic.List[object]]::new()
$secrets = [Collections.Generic.HashSet[string]]::new()
$now = @{}

$sdkSandbox = if ($env:PE_SDK_RELEASE_SANDBOX -and (Test-Path -LiteralPath $env:PE_SDK_RELEASE_SANDBOX -PathType Container)) { $env:PE_SDK_RELEASE_SANDBOX } elseif (Test-Path -LiteralPath "$PSScriptRoot\Machine.ps1" -PathType Leaf) { $PSScriptRoot } else {
  $pin = (Get-Content -Raw "$PSScriptRoot\..\..\global.json" | ConvertFrom-Json).'msbuild-sdks'.'Pe.Revit.Sdk'
  $nuget = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.nuget\packages' }
  Join-Path $nuget "pe.revit.sdk\$($pin.ToLowerInvariant())\tools\release-sandbox"
}
if (!(Test-Path -LiteralPath "$sdkSandbox\Machine.ps1" -PathType Leaf)) { throw "SDK release-sandbox not found at $sdkSandbox" }
. "$sdkSandbox\Machine.ps1"
. "$sdkSandbox\Msi.ps1"
Add-Type -Path "$sdkSandbox\Windows.cs" -ReferencedAssemblies System
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$null = Initialize-SandboxProduct @{
  productName           = 'Pe.Tools'
  productId             = 'Pe.Tools'
  vendor                = 'Positive Energy'
  localAppData          = $local
  roamingAppData        = $roaming
  installRoot           = $root
  sdkStateRoot          = $sdk
  revitAddinsRoot       = $addins
  processNames          = @('Revit', 'Pe.Host', 'Pe.Host.Tray')
  hostProcessNames      = @('Pe.Host', 'Pe.Host.Tray')
  serviceName           = 'host'
  statusEndpoint        = '/host/status'
  hostEntryRelativePath = 'apps/host/Pe.Host.exe'
  addinManifestName     = 'PeTools.addin'
  registryClassPattern  = 'Pe\.Tools|PeTools'
}

# Windows Terminal retitles consoles and hosts them elsewhere. The watcher needs the classic console.
$null = New-Item 'HKCU:\Console\%%Startup' -Force
foreach ($name in 'DelegationConsole', 'DelegationTerminal') { Set-ItemProperty -LiteralPath 'HKCU:\Console\%%Startup' -Name $name -Value '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}' }
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)

$receipt = Read-Json (Get-ChildItem $CandidateDirectory -Recurse -Filter '*.installer.json').FullName
$version = $receipt.releaseVersion
$oldVersions = @()
$parts = [version]($version -replace '-.*')
$later = "$($parts.Major).$($parts.Minor).$($parts.Build + 1)"
$later2 = "$($parts.Major).$($parts.Minor).$($parts.Build + 2)"
$candidate = (Get-ChildItem $CandidateDirectory -Recurse -Filter '*.msi').FullName
$installerCommands = @{ candidate = @(Read-InstallerCommands $candidate); old = @() }
$image = "$work\image"
$served = (New-Item -ItemType Directory -Force "$work\served").FullName
$next = "$served\Pe.Tools-$later.msi"
$next2 = "$served\Pe.Tools-$later2.msi"
$broken = "$served\Pe.Tools-$later-failing.msi"
[PeWindows]::StartEvents("$root\product.install.json")

function Wait-InstalledHost([string]$ExpectedVersion, [string]$NotInstance = '', [int]$TimeoutSeconds = 90) {
  $claimPath = "$root\services\host.json"
  Wait-Until $TimeoutSeconds "Installed Host $ExpectedVersion ready" {
    $claim = Read-Json $claimPath
    if ($claim.token) { $null = $secrets.Add($claim.token) }
    $status = Invoke-RestMethod "http://127.0.0.1:$($claim.port)/host/status" -Headers @{ 'X-Pe-Service-Token' = $claim.token } -TimeoutSec 5
    Need ($claim.version -eq $ExpectedVersion -and $claim.instanceId -ne $NotInstance -and $status.processId -eq $claim.pid) "services/host.json names $($claim.version), instance $($claim.instanceId)"
    $claim
  }
}

function Get-InstallMark {
  $claim = Read-Json "$root\services\host.json"
  $null = Invoke-RestMethod "http://127.0.0.1:$($claim.port)/host/status" -Headers @{ 'X-Pe-Service-Token' = $claim.token } -TimeoutSec 5
  $installedVersion = (Read-Json "$root\product.install.json").version
  $entryHash = (Get-FileHash -LiteralPath "$root\apps\host\Pe.Host.exe").Hash
  "$installedVersion|$($claim.instanceId)|$(@(Get-InstalledProduct).PSChildName -join ',')|$entryHash"
}

Phase 'candidate identity' @() {
  $hash = (Get-FileHash $candidate).Hash
  $listed = Get-Content (Get-ChildItem $CandidateDirectory -Recurse -Filter SHA256SUMS).FullName
  Need ("$($hash.ToLowerInvariant())  $(Split-Path $candidate -Leaf)" -in $listed) "Candidate $hash is not in SHA256SUMS"
  Need ($receipt.sha256.ToUpperInvariant() -eq $hash.ToUpperInvariant() -and $receipt.sourceRevision -match '^[0-9a-f]{40}$') 'The receipt does not describe these bytes'
  @{
    version = $version; sourceRevision = $receipt.sourceRevision; msiSha256 = $hash
    os = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').ProductName; build = [Environment]::OSVersion.Version.ToString(); cores = [Environment]::ProcessorCount
  }
}

Phase 'watcher sees a console' @() {
  $console = Start-Process cmd.exe -ArgumentList '/c pause' -PassThru
  $null = Wait-Until 15 'The watcher seeing a visible console' { @([PeWindows]::DrainEvents() | Where-Object { $console.Id -in $_.Ancestry.Pid }).Count }
  Stop-Process -Id $console.Id -ErrorAction SilentlyContinue
}

Phase 'expected files' @('candidate identity') {
  $null = Invoke-Msi "/a `"$candidate`" TARGETDIR=`"$image`" LocalAppDataFolder=`"$image\LocalApp`" AppDataFolder=`"$image\AppData`"" 'extract'
  $now.expected = Read-Tree "$image\LocalApp\Positive Energy\Pe.Tools"
  (Read-Tree "$image\AppData\Autodesk\Revit\Addins" 'Addins/').GetEnumerator() | ForEach-Object { $now.expected[$_.Key] = $_.Value }
  $manifest = Read-Json "$image\LocalApp\Positive Energy\Pe.Tools\product.install.json"
  $now.required = @(
    'apps/host/Pe.Host.exe',
    'apps/host/tray/Pe.Host.Tray.exe',
    'apps/pea/pea.exe',
    'apps/runtime/node.exe',
    'shims/pea.cmd',
    'cli/pe-revit/pe-revit.exe',
    'cli/pe-revit-updater/Pe.Revit.Updater.exe'
  ) + @($manifest.years | ForEach-Object { "Addins/$_/PeTools.addin"; "addins/Pe.App/$_/Pe.App.dll" })
  $absent = @($now.required | Where-Object { !$now.expected[$_] })
  Need (!$absent.Count) "The MSI lacks required v2 layout files: $($absent -join ', ')"
  @{ files = $now.expected.Count; required = $now.required }
}

Phase 'later releases built' @('expected files') {
  $manifest = "$image\LocalApp\Positive Energy\Pe.Tools\product.install.json"
  New-LaterMsi $candidate $manifest $later $next
  New-LaterMsi $candidate $manifest $later2 $next2
  New-LaterMsi $candidate $manifest $later $broken -Failing
  @{ version = $later; next = $next; version2 = $later2; next2 = $next2; broken = $broken }
}

$dotnet = "$env:ProgramFiles\dotnet"
Phase '.NET probe built' @() {
  if (!(Test-Path "$dotnet\sdk")) { return 'this machine has no .NET SDK' }
  $null = New-Item -ItemType Directory "$work\probe"
  [IO.File]::WriteAllText("$work\probe\probe.csproj", '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net$(BundledNETCoreAppTargetFrameworkVersion)</TargetFramework></PropertyGroup></Project>')
  [IO.File]::WriteAllText("$work\probe\probe.cs", 'System.Console.Write("started");')
  $build = Invoke-Tool "$dotnet\dotnet.exe" @('build', "$work\probe\probe.csproj", '-o', "$work\probe\out", '-nodeReuse:false', '-p:UseSharedCompilation=false', '-p:NuGetAudit=false')
  Need ($build.exitCode -eq 0) "The probe did not build: $($build.stdout)"
  $now.probe = "$work\probe\out\probe.exe"
  Need ((Invoke-Tool $now.probe @()).stdout -eq 'started') 'The probe does not start even with .NET'
}

Phase 'clean install' @('expected files') {
  $now.footprint = Get-Footprint
  $before = Read-Profile
  Need (!(Test-Path $root) -and !$before.path -and !$before.autostart -and !$before.shortcuts.Count) 'This machine already had Pe.Tools'
  Invoke-Msi "/i `"$candidate`"" 'clean-install'
}

Phase 'installer started the host' @('clean install') {
  $now.claim = Wait-InstalledHost $version ''
  Format-Claim $now.claim
}

Phase 'installed files match the MSI' @('clean install') {
  $installed = Read-Tree $root
  (Read-Tree $addins 'Addins/').GetEnumerator() | ForEach-Object { $installed[$_.Key] = $_.Value }
  $absent = @($now.required | Where-Object { !$installed[$_] })
  Need (!$absent.Count) "Required files are missing: $($absent -join ', ')"
  $different = Compare-Tree $now.expected $installed
  $different | Set-Content "$out/different-files.txt"
  Need (!$different.Count) "$($different.Count) of $($now.expected.Count) files differ: $($different | Select-Object -First 5)"
  $installed.Count
}

Phase 'PATH, autostart and shortcuts' @('clean install') {
  $found = Read-Profile
  Need ($found.path -eq 1) "Found $($found.path) shims entries in the user PATH"
  Need ($found.autostart -eq "`"$root\apps\host\Pe.Host.exe`"") "Autostart is: $($found.autostart)"
  Need ($found.shortcuts.Count -ge 1) "Shortcuts: $($found.shortcuts -join ', ')"
  $found
}

Phase 'installed v2 tools and pea shim' @('installer started the host') {
  $env:Path = "$env:Path;$([Environment]::GetEnvironmentVariable('Path', 'User'))"
  $cli = Invoke-Tool "$root\cli\pe-revit\pe-revit.exe" @('version', '--json')
  Need ($cli.exitCode -eq 0 -and $cli.stdout -match '"cliVersion"') "pe-revit version exited $($cli.exitCode): $($cli.stdout) $($cli.stderr)"
  $doctor = Invoke-Sdk @('doctor')
  Need ($doctor.exitCode -eq 0 -and $null -ne $doctor.body) "pe-revit doctor failed: $($doctor.stdout) $($doctor.stderr)"
  $updateStatus = Invoke-Sdk @('update', 'status')
  Need ($updateStatus.exitCode -eq 0) "pe-revit update status failed: $($updateStatus.stdout) $($updateStatus.stderr)"
  $pea = Invoke-Tool "$root\shims\pea.cmd" @('host', 'status', '--json')
  Need ($pea.exitCode -eq 0 -and @(($pea.stdout | ConvertFrom-Json).sessions).Count -eq 0) "pea.cmd host status exited $($pea.exitCode): $($pea.stdout) $($pea.stderr)"
  @{ sdk = ($cli.stdout | ConvertFrom-Json).cliVersion; updateStatus = $updateStatus.body; peaSessions = 0 }
}

Phase 'tools start without system .NET' @('clean install', '.NET probe built') {
  $hidden = "$env:ProgramFiles\dotnet-hidden"
  $keys = 'HKLM:\SOFTWARE\dotnet', 'HKLM:\SOFTWARE\WOW6432Node\dotnet'
  $saved = @{}; Get-ChildItem Env:DOTNET* | ForEach-Object { $saved[$_.Name] = $_.Value; Remove-Item "Env:$($_.Name)" }
  $probe = $now.probe
  try {
    if (Test-Path $dotnet) { Rename-Item $dotnet $hidden }
    foreach ($key in $keys) { if (Test-Path $key) { Rename-Item $key 'dotnet-hidden' } }
    if ($probe) {
      $refused = Invoke-Tool $probe @()
      Need ($refused.exitCode -ne 0 -and $refused.stdout -ne 'started') 'A .NET program still starts, so .NET is not hidden'
    }
    $cli = Invoke-Tool "$root\cli\pe-revit\pe-revit.exe" @('version', '--json')
    Need ($cli.exitCode -eq 0 -and $cli.stdout -match '"cliVersion"') "self-contained pe-revit exited $($cli.exitCode): $($cli.stderr)"
    $updater = Invoke-Tool "$root\cli\pe-revit-updater\Pe.Revit.Updater.exe" @('--help')
    Need ($updater.exitCode -eq 0) "self-contained Pe.Revit.Updater exited $($updater.exitCode): $($updater.stderr)"
    $seat = Invoke-Sdk @('seat', 'status')
    Need ($seat.exitCode -eq 0) "seat status failed without .NET: $($seat.stdout) $($seat.stderr)"
    @{ cli = ($cli.stdout | ConvertFrom-Json).cliVersion; probeExit = $(if ($probe) { $refused.exitCode } else { 'no-dotnet' }) }
  } finally {
    if (Test-Path $hidden) { Rename-Item $hidden $dotnet }
    foreach ($key in $keys) { if (Test-Path "$key-hidden") { Rename-Item "$key-hidden" 'dotnet' } }
    $saved.Keys | ForEach-Object { Set-Item "Env:$_" $saved[$_] }
  }
}

Phase 'installed MCP finds no Revit' @('installer started the host') {
  $headers = @{ Accept = 'application/json, text/event-stream' }
  $call = { param($body) Invoke-WebRequest "http://127.0.0.1:$($now.claim.port)/pe/mcp" -Method Post -UseBasicParsing -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 6) -TimeoutSec 30 }
  $hello = & $call @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'installer-proof'; version = '1' } } }
  $headers['mcp-session-id'] = [string]$hello.Headers['mcp-session-id']; $headers['mcp-protocol-version'] = '2025-11-25'
  try {
    $null = & $call @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
    Wait-Until 30 'pe_find reading this machine' {
      $answer = (& $call @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'pe_find'; arguments = @{} } }).Content | ConvertFrom-Json
      $machine = ($answer.result.content[0].text | ConvertFrom-Json).machine
      Need ($machine.host.instanceId -eq $now.claim.instanceId -and $machine.revit.sessions -is [array] -and !$machine.revit.sessions.Count) "pe_find answered: $($answer | ConvertTo-Json -Depth 5 -Compress)"
      @{ instanceId = $machine.host.instanceId; revitSessions = 0 }
    }
  } finally { $null = Invoke-WebRequest "http://127.0.0.1:$($now.claim.port)/pe/mcp" -Method Delete -UseBasicParsing -Headers $headers -TimeoutSec 10 }
}

Phase 'tray window shown' @('installer started the host') {
  $shortcut = (Read-Profile).shortcuts | Where-Object { $_ -like "$([Environment]::GetFolderPath('Programs'))*" } | Select-Object -First 1
  if ($shortcut) { Start-Process $shortcut }
  else { Start-Process "$root\apps\host\Pe.Host.exe" -ArgumentList '--show-tray' }
  $shown = Wait-Until 60 'The tray window appearing' {
    $trays = @(Get-Process Pe.Host.Tray -ErrorAction Stop).Id
    @([PeWindows]::Find('Pe.Tools', $true) | Where-Object { $_.Pid -in $trays })[0]
  }
  $shown
}

$standIn = "$work\Revit.exe"
Phase 'Revit with Pe.Tools blocks upgrade' @('installed v2 tools and pea shim', 'later releases built') {
  Add-Type -OutputAssembly $standIn -OutputType WindowsApplication -TypeDefinition @'
public static class Revit {
  public static void Main(string[] args) {
    if (args.Length == 1) System.Reflection.Assembly.LoadFrom(args[0]);
    System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);
  }
}
'@
  $addin = "$root\addins\Pe.App\2023\Pe.App.dll"
  $revit = Start-Process $standIn -ArgumentList "`"$addin`"" -PassThru
  try {
    $null = Wait-Until 15 'The stand-in Revit loading Pe.App.dll' { Need (!$revit.HasExited) 'it exited'; try { [IO.File]::Open($addin, 'Open', 'ReadWrite', 'None').Dispose() } catch [IO.IOException], [UnauthorizedAccessException] { $true } }
    $before = Get-InstallMark
    $null = Invoke-Msi "/i `"$next`"" 'install-with-revit-open' 1603
    Need ((Get-InstallMark) -eq $before) 'A blocked install changed the installation or its host'
    @{ msiExit = 1603 }
  } finally { Stop-Process -Id $revit.Id -Force -ErrorAction SilentlyContinue }
}

Phase 'failed upgrade rolls back cleanly' @('later releases built', 'installer started the host') {
  $now.files = @(Add-UserFiles)
  $before = Read-Json "$root\services\host.json"
  $null = Invoke-Msi "/i `"$broken`"" 'failing-upgrade' 1603
  $claim = Wait-InstalledHost $version ''
  $installed = Read-Tree $root
  (Read-Tree $addins 'Addins/').GetEnumerator() | ForEach-Object { $installed[$_.Key] = $_.Value }
  $different = Compare-Tree $now.expected $installed
  Need (!$different.Count) "Rollback left $($different.Count) different files: $($different | Select-Object -First 5)"
  Need (@(Get-InstalledProduct).Count -eq 1) "Rollback left $(@(Get-InstalledProduct).Count) registered products"
  Confirm-UserFiles $now.files
  @{ host = Format-Claim $claim; previousInstanceId = $before.instanceId }
}

Phase 'upgrade N to N+1 stops incumbent and starts healthy successor' @('later releases built', 'installer started the host') {
  if (!$now.files) { $now.files = @(Add-UserFiles) }
  $before = Read-Json "$root\services\host.json"

  Add-Type -AssemblyName System.Security
  $seededPfx = 'C:\GateTemp\sandbox-proof.pfx'
  $seededCert = Test-Path -LiteralPath $seededPfx
  if ($seededCert) {
    $pwd = ConvertTo-SecureString 'sandbox-proof' -AsPlainText -Force
    $cert = Import-PfxCertificate -FilePath $seededPfx -CertStoreLocation 'Cert:\CurrentUser\My' -Password $pwd
  } else {
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Pe.Tools Sandbox Proof' -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(2)
    $cerPath = "$work\sandbox-proof.cer"
    $null = Export-Certificate -Cert $cert -FilePath $cerPath -Force
    & certutil.exe -f -addstore Root $cerPath | Out-Null
    Need ($LASTEXITCODE -eq 0) "certutil Root failed with exit $LASTEXITCODE"
    & certutil.exe -f -addstore TrustedPublisher $cerPath | Out-Null
    Need ($LASTEXITCODE -eq 0) "certutil TrustedPublisher failed with exit $LASTEXITCODE"
  }

  $db = Open-MsiDatabase $candidate 0
  $upgradeCode = @(Read-MsiRows $db "SELECT ``Value`` FROM ``Property`` WHERE ``Property``='UpgradeCode'" 1)[0][0]
  $db = $null; Close-Msi
  Need ([bool]$upgradeCode) 'Could not read UpgradeCode from candidate MSI'

  try {
    foreach ($msiFile in @($next, $next2)) {
      $signed = Set-AuthenticodeSignature -FilePath $msiFile -Certificate $cert -HashAlgorithm SHA256
      Need ($signed.Status -eq 'Valid') "Failed signing $msiFile : $($signed.Status) $($signed.StatusMessage)"
    }

    $policyPath = "$root\release-publisher-policy.json"
    $manifestPath = "$root\releases.json"
    $sigPath = "$manifestPath.p7s"
    $policyObj = @{
      expectedSubject          = $cert.Subject
      allowedRootThumbprints   = @($cert.Thumbprint)
      allowedIssuerThumbprints = @($cert.Thumbprint)
      requireTimestamp         = $false
    }
    [IO.File]::WriteAllText($policyPath, ($policyObj | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))

    $writeSignedManifest = {
      param([string]$targetVer, [string]$msiPath, [long]$gen)
      $msiInfo = Get-Item -LiteralPath $msiPath
      $msiHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
      $manifestObj = [ordered]@{
        schemaVersion       = 1
        productId           = 'Pe.Tools'
        channel             = 'stable'
        selectionGeneration = $gen
        currentSemVer       = $targetVer
        releases            = @(
          [ordered]@{
            productId           = 'Pe.Tools'
            channel             = 'stable'
            architecture        = 'x64'
            upgradeCode         = $upgradeCode
            semVer              = $targetVer
            msiProductVersion   = ($targetVer -replace '-.*$', '')
            persistedStateMajor = 1
            artifactRelativePath = $msiPath
            sizeBytes           = [long]$msiInfo.Length
            sha256              = $msiHash
            selectionGeneration = $gen
            publishedAtUtc      = [datetime]::UtcNow.ToString('O')
          }
        )
      }
      $manifestJson = $manifestObj | ConvertTo-Json -Depth 8
      [IO.File]::WriteAllText($manifestPath, $manifestJson, [Text.UTF8Encoding]::new($false))
      $bytes = [IO.File]::ReadAllBytes($manifestPath)
      $cms = New-Object System.Security.Cryptography.Pkcs.SignedCms (New-Object System.Security.Cryptography.Pkcs.ContentInfo (,$bytes)), $true
      $signer = New-Object System.Security.Cryptography.Pkcs.CmsSigner $cert
      $signer.DigestAlgorithm = [System.Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1')
      $signer.IncludeOption = [System.Security.Cryptography.X509Certificates.X509IncludeOption]::WholeChain
      $cms.ComputeSignature($signer)
      [IO.File]::WriteAllBytes($sigPath, $cms.Encode())
    }

    $openHostSession = {
      param([int]$Port)
      $nav = Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -Headers @{ Accept = 'text/html' } -TimeoutSec 15
      $setCookies = @($nav.Headers['Set-Cookie'])
      $cookieVal = $null
      foreach ($sc in $setCookies) {
        if ($sc -match 'pe-browser-host=([^;\s,]+)') { $cookieVal = $Matches[1]; break }
      }
      Need ([bool]$cookieVal) "Host on port $Port did not mint pe-browser-host cookie"
      $ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession
      $ws.Cookies.Add([Uri]"http://127.0.0.1:$Port/", (New-Object System.Net.Cookie('pe-browser-host', $cookieVal, '/')))
      @{
        Session = $ws
        Headers = @{
          Origin                 = "http://127.0.0.1:$Port"
          'Sec-Fetch-Site'       = 'same-origin'
          'X-Pe-Runtime-Service' = 'host'
        }
      }
    }

    & $writeSignedManifest $later $next 1

    $hBefore = & $openHostSession ([int]$before.port)
    $null = Invoke-RestMethod "http://127.0.0.1:$($before.port)/host/update/automatic" -Method Post -WebSession $hBefore.Session -Headers $hBefore.Headers -ContentType 'application/json' -Body '{"enabled":false}' -TimeoutSec 15
    $offerN1 = Invoke-RestMethod "http://127.0.0.1:$($before.port)/host/update?recheck=1" -WebSession $hBefore.Session -Headers $hBefore.Headers -TimeoutSec 30
    Need ($offerN1.check.ok -and $offerN1.check.targetSemVer -eq $later -and [bool]$offerN1.check.planId) "Expected N+1 offer for $later, got: $($offerN1 | ConvertTo-Json -Compress -Depth 6)"

    $applyRes = Invoke-RestMethod "http://127.0.0.1:$($before.port)/host/update" -Method Post -WebSession $hBefore.Session -Headers $hBefore.Headers -ContentType 'application/json' -Body (@{ planId = $offerN1.check.planId; surface = 'web' } | ConvertTo-Json -Compress) -TimeoutSec 30
    Need ($applyRes.accepted -and $applyRes.status -eq 'installing') "Detached self-update handoff failed: $($applyRes | ConvertTo-Json -Compress -Depth 6)"

    $claim = Wait-InstalledHost $later $before.instanceId 150
    $settled = Wait-Until 90 'Detached Pe.Revit.Updater receipts settled with msiExitCode 0 and healthy successor' {
      $st = Invoke-Sdk @('update', 'status', '--product-id', 'Pe.Tools')
      $r = $st.body.latestReceipts
      if ($r -and $r.install -and $r.successorHealth) { return $r }
      return $null
    }
    Need ($settled.install.succeeded -and [int]$settled.install.msiExitCode -eq 0) "Expected detached updater msiexec exit 0 (not 3010!), got exit=$($settled.install.msiExitCode) detail=$($settled.install.detail)"
    Need ($settled.successorHealth.healthy -and $settled.successorHealth.observedVersion -eq $later) "Expected healthy successor $later, got: $($settled.successorHealth | ConvertTo-Json -Compress)"
    Confirm-UserFiles $now.files
    Need (@(Get-InstalledProduct).Count -eq 1) "Upgrade left $(@(Get-InstalledProduct).Count) registered products"

    & $writeSignedManifest $later2 $next2 2
    $hAfter = & $openHostSession ([int]$claim.port)
    $offerN2 = Invoke-RestMethod "http://127.0.0.1:$($claim.port)/host/update?recheck=1" -WebSession $hAfter.Session -Headers $hAfter.Headers -TimeoutSec 30
    Need ($offerN2.check.ok -and $offerN2.check.targetSemVer -eq $later2 -and [bool]$offerN2.check.planId) "Expected N+2 offer for $later2, got: $($offerN2 | ConvertTo-Json -Compress -Depth 6)"
    Need ($offerN2.phase -ne 'succeeded') "Prior succeeded receipt hid N+2 offer: phase=$($offerN2.phase)"
    Need ($offerN2.check.planId -ne $settled.planId) "N+2 offer reused prior planId $($settled.planId)"

    @{
      from                = $version
      to                  = $later
      detachedMsiExitCode = [int]$settled.install.msiExitCode
      successorHealthy    = $settled.successorHealth.healthy
      nextOfferVersion    = $offerN2.check.targetSemVer
      nextOfferPhase      = $offerN2.phase
      host                = Format-Claim $claim
    }
  } finally {
    Remove-Item -LiteralPath "$root\releases.json", "$root\releases.json.p7s", "$root\release-publisher-policy.json" -Force -ErrorAction SilentlyContinue
    $stores = if ($seededCert) { @('Cert:\CurrentUser\My') } else { @('Cert:\CurrentUser\My', 'Cert:\LocalMachine\Root', 'Cert:\LocalMachine\TrustedPublisher') }
    foreach ($storePath in $stores) {
      Get-ChildItem -LiteralPath $storePath -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $cert.Thumbprint } | Remove-Item -Force -ErrorAction SilentlyContinue
    }
  }
}

Phase 'uninstall leaves only user data' @('clean install') {
  $result = Uninstall-Product 'uninstall'
  $found = Read-Profile
  Need (!$found.path -and !$found.autostart -and !$found.shortcuts.Count) "Left behind: $($found | ConvertTo-Json -Compress)"
  Need (!@(Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue).Count) 'Host or tray still running'
  $left = Select-Leftover $now.footprint (Get-Footprint)
  Save-Json $left "$out/leftovers.json"
  Need (!$left.Count) "Left behind: $($left -join ', ')"
  if ($now.files) { Confirm-UserFiles $now.files }
  $result
}

[PeWindows]::StopEvents()
if (Test-Path "$root\logs") { Copy-Item "$root\logs" "$out/product-logs" -Recurse }
Phase 'evidence is complete and holds no secret' @() {
  Need ([PeWindows]::DroppedEvents() -eq 0) "The watcher dropped $([PeWindows]::DroppedEvents()) windows"
  Need ($secrets.Count) 'No service token was read, so nothing was searched for'
  $leaks = @(Get-ChildItem $out -Recurse -File -Exclude *.png, *.zip | Where-Object { $text = Read-Shared $_.FullName; @($secrets | Where-Object { $text.Contains($_) }).Count })
  $leaks | Remove-Item -Force
  Need (!$leaks.Count) "Removed evidence that held a secret: $($leaks.Name -join ', ')"
}
if ($env:GITHUB_STEP_SUMMARY) {
  "| Phase | Result | Seconds |`n|---|---|---|" | Add-Content $env:GITHUB_STEP_SUMMARY
  $phases | ForEach-Object { "| $($_.name) | $($_.status) | $($_.seconds) |" } | Add-Content $env:GITHUB_STEP_SUMMARY
}
$bad = @($phases | Where-Object status -ne 'passed')
if ($bad.Count) { throw "Not proven: $(@($bad | ForEach-Object { "$($_.name) ($($_.status))" }) -join ', ')" }
