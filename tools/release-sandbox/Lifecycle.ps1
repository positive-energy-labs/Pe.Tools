# Drives a throwaway Windows machine through everything an installer can do to a user, without Revit.
# It replaces the machine's Pe.Tools install, so it refuses to run outside CI and Windows Sandbox.
# Windows PowerShell 5.1, because that is what a clean Windows has.
param(
  [Parameter(Mandatory)][string]$CandidateDirectory,
  [Parameter(Mandatory)][string]$ReleaseDirectory,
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

# Windows Terminal retitles consoles and hosts them elsewhere. The watcher needs the classic console.
$null = New-Item 'HKCU:\Console\%%Startup' -Force
foreach ($name in 'DelegationConsole', 'DelegationTerminal') { Set-ItemProperty -LiteralPath 'HKCU:\Console\%%Startup' -Name $name -Value '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}' }

# .NET Framework otherwise writes a byte order mark ahead of whatever a tool is sent on stdin.
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)

$receipt = Read-Json (Get-ChildItem $CandidateDirectory -Recurse -Filter '*.installer.json').FullName
$version = $receipt.releaseVersion
$oldVersions = '0.7.42', '0.7.47'
$parts = [version]($version -replace '-.*')
$later = "$($parts.Major).$($parts.Minor).$($parts.Build + 1)"
$candidate = (Get-ChildItem $CandidateDirectory -Recurse -Filter '*.msi').FullName
$old = @{}; foreach ($name in $oldVersions) { $old[$name] = (Get-ChildItem "$ReleaseDirectory\v$name" -Filter '*.msi').FullName }
$installerCommands = @{ candidate = @(Read-InstallerCommands $candidate); old = @($oldVersions | ForEach-Object { Read-InstallerCommands $old[$_] }) }
$image = "$work\image"
$served = (New-Item -ItemType Directory -Force "$work\served").FullName
$next = "$served\Pe.Tools-$later.msi"
$broken = "$served\Pe.Tools-$later-failing.msi"
$currentUpdate = '^sdk/sessions/updates/{0}\.progress\.json(\.tail)?$'
$currentLog = 'sdk/sessions/updates/{0}\.progress\.json\.msi\.log(\.tail)?$'
[PeWindows]::StartEvents("$root\product.payloads.json")

Phase 'candidate identity' @() {
  $hash = (Get-FileHash $candidate).Hash
  $listed = Get-Content (Get-ChildItem $CandidateDirectory -Recurse -Filter SHA256SUMS).FullName
  Need ("$($hash.ToLowerInvariant())  $(Split-Path $candidate -Leaf)" -in $listed) "Candidate $hash is not in SHA256SUMS"
  Need ($receipt.sha256 -eq $hash -and $receipt.sourceRevision -match '^[0-9a-f]{40}$' -and $receipt.productVersion -eq "$parts") 'The receipt does not describe these bytes'
  $webView = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  @{
    version = $version; sourceRevision = $receipt.sourceRevision; msiSha256 = $hash
    os = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').ProductName; build = [Environment]::OSVersion.Version.ToString(); cores = [Environment]::ProcessorCount
    smartAppControl = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
    webView2 = (Get-ItemProperty $webView -ErrorAction SilentlyContinue).pv
    vcRuntime = (Get-Item "$env:WINDIR\System32\vcruntime140.dll" -ErrorAction SilentlyContinue).VersionInfo.FileVersion
  }
}
Phase 'watcher sees a console' @() {
  # Judge the recorded event: with no keyboard attached the console can close before anyone looks for it.
  $console = Start-Process cmd.exe -ArgumentList '/c pause' -PassThru
  $null = Wait-Until 15 'The watcher seeing a visible console' { @([PeWindows]::DrainEvents() | Where-Object { $console.Id -in $_.Ancestry.Pid }).Count }
  Stop-Process -Id $console.Id -ErrorAction SilentlyContinue
}
Phase 'expected files' @('candidate identity') {
  $null = Invoke-Msi "/a `"$candidate`" TARGETDIR=`"$image`" LocalAppDataFolder=`"$image\LocalApp`" AppDataFolder=`"$image\AppData`"" 'extract'
  $now.expected = Read-Tree "$image\LocalApp\Positive Energy\Pe.Tools"
  (Read-Tree "$image\AppData\Autodesk\Revit\Addins" 'Addins/').GetEnumerator() | ForEach-Object { $now.expected[$_.Key] = $_.Value }
  $manifest = Read-Json "$image\LocalApp\Positive Energy\Pe.Tools\product.payloads.json"
  $names = { param($rows) (@($rows | ForEach-Object { "$($_.type):$($_.name)" } | Sort-Object) -join ' ') }
  $promised = & $names $receipt.payloads
  Need ($promised -and $promised -eq (& $names $manifest.payloads) -and $promised -eq (& $names (Read-Json "$PSScriptRoot\..\..\product.payloads.json").payloads)) 'The receipt, the MSI and product.payloads.json name different payloads'
  $staged = ($receipt.staged | Measure-Object Files -Sum).Sum
  Need ($now.expected.Count -eq $staged + 1) "The MSI holds $($now.expected.Count) files, the receipt staged $staged and one manifest"
  $now.required = @(Get-RequiredFiles $manifest | Sort-Object -Unique)
  $absent = @($now.required | Where-Object { !$now.expected[$_] })
  Need ($now.required.Count -gt $receipt.payloads.Count -and !$absent.Count) "The MSI lacks: $($absent -join ', ')"
  @{ files = $now.expected.Count; required = $now.required }
}
Phase 'later releases built' @('expected files') {
  $manifest = "$image\LocalApp\Positive Energy\Pe.Tools\product.payloads.json"
  New-LaterMsi $candidate $manifest $later $next
  New-LaterMsi $candidate $manifest $later $broken -Failing
  Copy-Item -LiteralPath $candidate -Destination $served
  $server = Start-Process "$image\LocalApp\Positive Energy\Pe.Tools\bin\runtime\node.exe" -ArgumentList (Join-Arguments @("$sdkSandbox\staged-asset.mjs", $served, "$work\port.txt")) -WindowStyle Hidden -PassThru
  $now.server = $server.Id
  $now.port = [int](Wait-Until 15 'The release server starting' { Get-Content "$work\port.txt" -ErrorAction Stop })
  @{ version = $later; port = $now.port }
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
Phase 'installer started the host' @('clean install') { $now.claim = Wait-Host $version ''; Format-Claim $now.claim }
Phase 'installed files match the MSI' @('clean install') {
  $installed = Read-Tree $root
  (Read-Tree $addins 'Addins/').GetEnumerator() | ForEach-Object { $installed[$_.Key] = $_.Value }
  $absent = @($now.required | Where-Object { !$installed[$_] })
  Need (!$absent.Count) "Required files are missing: $($absent -join ', ')"
  $different = Compare-Tree $now.expected $installed
  $different | Set-Content "$out/different-files.txt"
  Need (!$different.Count) "$($different.Count) of $($now.expected.Count) files are missing, changed or unexpected: $($different | Select-Object -First 5)"
  $installed.Count
}
Phase 'PATH, autostart and shortcuts' @('clean install') {
  $found = Read-Profile
  Need ($found.path -eq 1) "Found $($found.path) shims entries in the user PATH"
  Need ($found.autostart -eq "`"$root\bin\host\Pe.Host.exe`"") "Autostart is: $($found.autostart)"
  Need ($found.shortcuts.Count -eq 2) "Shortcuts: $($found.shortcuts -join ', ')"
  $found
}
Phase 'installed tools' @('installer started the host') {
  # A shell the user opens now has the new PATH. This one started before the install.
  $env:Path = "$env:Path;$([Environment]::GetEnvironmentVariable('Path', 'User'))"
  $run = Invoke-Tool "$root\shims\pe-revit.exe" @('version')
  Need ($run.exitCode -eq 0 -and $run.stdout -match '\d+\.\d+\.\d+') "pe-revit version exited $($run.exitCode): $($run.stdout) $($run.stderr)"
  $doctor = Invoke-Sdk 'doctor'
  # No Revit is installed here.
  $wrong = @($doctor.result.checks | Where-Object { !$_.ok -and !$_.advisory -and $_.id -ne 'revit-installs' })
  Need (@($doctor.result.checks).Count -gt 5 -and !$wrong.Count) "doctor: $($wrong | ConvertTo-Json -Depth 6 -Compress)"
  $check = Invoke-Sdk 'update', 'check'
  Need ($check.exitCode -eq 0 -and $check.result.current -eq $version -and !@($check.result.blockers).Count) "update check: $($check | ConvertTo-Json -Depth 6 -Compress)"
  $pea = Invoke-Tool "$root\shims\pea.exe" @('host', 'status', '--json')
  Need ($pea.exitCode -eq 0 -and @(($pea.stdout | ConvertFrom-Json).sessions).Count -eq 0) "pea host status exited $($pea.exitCode): $($pea.stdout) $($pea.stderr)"
  @{ sdk = $run.stdout.Trim(); doctor = @($doctor.result.checks | ForEach-Object { "$($_.id)=$($_.ok) $($_.detail)" }); latest = $check.result.latest }
}
Phase 'installed Space runner answers' @('clean install') {
  $fence = @{ incarnationId = 'proof'; openId = 'proof'; keyEpoch = 0 }
  $place = @{ hostDocumentKey = 'proof'; linkUniqueId = $null }
  $request = @{
    schemaVersion = 1
    question = @{ kind = 'corridor'; corridor = @{ box = @(0, 0, 0.5, 32, 20, 11.5) } }
    snapshot = @{
      schemaVersion = 1; observationId = 'proof-corridor'; observedAt = '2026-12-16T10:30:00Z'; ruleVersion = 'space-replay/1'; frame = 'host-internal-ft'
      basis = @{ hostDocumentKey = 'proof'; fence = $fence; revision = 9; sources = @(@{
            placement = $place; documentKey = 'proof'; toHost = @(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); availability = 'loaded'; openWorksets = ''
            revision = @{ kind = 'observed'; changeRevision = 9; version = 'v1'; reason = $null; opening = $fence; basis = @{ key = 'proof'; source = 'local'; fence = $fence; revision = 9 } }
          }) }
      searches = @(@{ boxes = @(, @{ minX = 0; minY = 0; minZ = 0; maxX = 40; maxY = 25; maxZ = 14 }); detail = 'mesh'; omissions = @()
          rules = @{ sources = @('Host'); categories = @(); kinds = @('Solid', 'Mesh'); layers = @(); exclusions = @(); acquisitionRequested = $true } })
      coverage = @(); chunks = @(); sources = @(@{ sourceIndex = 0; kind = 'Host'; placement = $place; documentKey = 'proof'; elements = @() })
    }
  }
  $json = [Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Depth 12 -Compress))
  $frame = [Text.Encoding]::ASCII.GetBytes('PESR') + [BitConverter]::GetBytes(1) + [BitConverter]::GetBytes($json.Length) + $json + [BitConverter]::GetBytes(0)
  $space = (Read-Json "$root\product.payloads.json").payloads | Where-Object name -eq 'space'
  $run = Invoke-Tool "$root\bin\space\$($space.entry)" @() $frame
  $answer = $run.stdout | ConvertFrom-Json
  Need ($run.exitCode -eq 0 -and $answer.status -eq 'answered' -and $answer.provenance.observationId -eq 'proof-corridor') "Space runner exited $($run.exitCode): $($run.stdout) $($run.stderr)"
  $answer.status
}
Phase 'installed host reads a load report' @('installer started the host') {
  $reader = & "$PSScriptRoot\LoadReport.ps1" -InstalledRoot $root -Output "$out\load-report.json"
  $report = "$work\sample.r10"
  $made = Invoke-Tool "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\SampleReport.ps1", '-Path', $report)
  Need ($made.exitCode -eq 0) "The sample report was not written: $($made.stderr)"
  [IO.File]::WriteAllText("$work\report-request.json", (@{ path = $report } | ConvertTo-Json))
  $hadScratch = Test-Path "$root\scratch"
  $run = Invoke-Tool "$root\shims\pea.exe" @('host', 'call', '--key', 'rhvac.open', '--request-file', "$work\report-request.json")
  Need ($run.exitCode -eq 0 -and $run.stdout -match 'Sample system') "pea host call rhvac.open exited $($run.exitCode): $($run.stdout) $($run.stderr)"
  if (!$hadScratch -and !(Get-ChildItem "$root\scratch" -ErrorAction SilentlyContinue)) { Remove-Item "$root\scratch" -ErrorAction SilentlyContinue }
  $reader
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
Phase 'browser shows the product' @('installer started the host') {
  function Pea { $run = Invoke-Tool "$root\shims\pea.exe" (@('browser') + $args); Need ($run.exitCode -eq 0) "pea browser $args exited $($run.exitCode): $($run.stderr)"; $answer = $run.stdout | ConvertFrom-Json; $answer }
  $session = Pea launch --headless --viewport 1440x900
  try {
    $page = @(Pea targets $session.id | Where-Object type -eq 'page')[0]
    [IO.File]::WriteAllText("$work\navigate.json", (@{ url = "http://127.0.0.1:$($now.claim.port)/settings" } | ConvertTo-Json))
    [IO.File]::WriteAllText("$work\read.json", (@{ expression = 'JSON.stringify({ href: location.href, text: document.body.innerText, shown: [...document.querySelectorAll("main[aria-label=settings]")].some((node) => node.checkVisibility()) })'; returnByValue = $true } | ConvertTo-Json))
    $null = Pea $session.id Page.navigate --target $page.id --params-file "$work\navigate.json"
    try {
      Wait-Until 30 'Settings naming the installed version' {
        $state = (Pea $session.id Runtime.evaluate --target $page.id --params-file "$work\read.json").result.value | ConvertFrom-Json
        Need ($state.shown -and $state.text -match "$([regex]::Escape($version)) . installed" -and $state.text -match 'No Revit is running') "The page shows: $($state.text)"
        $state.text.Substring(0, 300)
      }
    } finally { $null = Pea $session.id shot --target $page.id --out "$out/settings.png" }
  } finally { $null = Pea stop $session.id }
}
Phase 'tray window shown' @('installer started the host') {
  Start-Process ((Read-Profile).shortcuts | Where-Object { $_ -like "$([Environment]::GetFolderPath('Programs'))*" })
  $shown = Wait-Until 60 'The tray window appearing' {
    $trays = @(Get-Process Pe.Host.Tray -ErrorAction Stop).Id
    @([PeWindows]::Find('Pe.Tools', $true) | Where-Object { $_.Pid -in $trays })[0]
  }
  Start-Sleep -Seconds 2
  $screen = [Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($screen.X, $screen.Y, 0, 0, $screen.Size)
  $bitmap.Save("$out/desktop.png"); $graphics.Dispose(); $bitmap.Dispose()
  $shown
}
# Starts the host as Windows does at sign-in, with Notepad in front, and records who takes the keyboard.
function Measure-Foreground([int]$Starts) {
  $notepad = "$work\front\notepad.exe"
  # Windows Sandbox ships no Notepad, so the window in front is our own, under the same process name.
  if (!(Test-Path $notepad)) {
    $null = New-Item -ItemType Directory -Force (Split-Path $notepad)
    Add-Type -OutputAssembly $notepad -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public static class Front { [System.STAThread] public static void Main() { System.Windows.Forms.Application.Run(new System.Windows.Forms.Form()); } }'
  }
  try {
    foreach ($start in 1..$Starts) {
      Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue | Stop-Process -Force
      $null = Wait-Until 15 'The host stopping' { ![PeWindows]::Find('Pe.Tools', $false).Count }
      if ([PeWindows]::ForegroundProcess() -ne 'notepad') {
        Get-Process notepad -ErrorAction SilentlyContinue | Stop-Process -Force
        $front = Start-Process $notepad -PassThru
        # A program started by a script may not take the foreground by itself, so ask as a user's key press would.
        $null = Wait-Until 15 'Notepad coming to the front' { $front.Refresh(); [PeWindows]::BringToFront($front.MainWindowHandle); [PeWindows]::ForegroundProcess() -eq 'notepad' }
        Start-Sleep -Milliseconds 500
      }
      Start-Process "$root\bin\host\Pe.Host.exe"
      $seen = [PeWindows]::WatchForeground('Pe.Tools', 2000, 45000)
      Need $seen.WindowSeen 'The tray window was never created, so an unmoved foreground proves nothing'
      [pscustomobject]@{ start = $start; taken = @($seen.Taken); trayTookIt = $seen.Taken -contains 'Pe.Host.Tray'; endedOn = [PeWindows]::ForegroundProcess() }
    }
  } finally { Get-Process notepad -ErrorAction SilentlyContinue | Stop-Process -Force }
}
Phase 'tray never takes the keyboard' @('installer started the host') {
  $starts = @(Measure-Foreground 5)
  Save-Json $starts "$out/foreground-candidate.json"
  Need (!@($starts | Where-Object { $_.taken.Count -or $_.endedOn -ne 'notepad' }).Count) "The foreground moved: $($starts | ConvertTo-Json -Compress)"
  $now.claim = Wait-Host $version $now.claim.instanceId
  "$($starts.Count) starts, foreground never moved"
}
Phase 'tools start without .NET' @('clean install', '.NET probe built') {
  $hidden = "$env:ProgramFiles\dotnet-hidden"
  $keys = 'HKLM:\SOFTWARE\dotnet', 'HKLM:\SOFTWARE\WOW6432Node\dotnet'
  $saved = @{}; Get-ChildItem Env:DOTNET* | ForEach-Object { $saved[$_.Name] = $_.Value; Remove-Item "Env:$($_.Name)" }
  $worker = $null; $probe = $now.probe
  try {
    if (Test-Path $dotnet) { Rename-Item $dotnet $hidden }
    foreach ($key in $keys) { if (Test-Path $key) { Rename-Item $key 'dotnet-hidden' } }
    if ($probe) {
      $refused = Invoke-Tool $probe @()
      Need ($refused.exitCode -ne 0 -and $refused.stdout -ne 'started') 'A .NET program still starts, so .NET is not hidden'
    }
    $cli = Invoke-Tool "$root\shims\pe-revit.exe" @('version')
    Need ($cli.exitCode -eq 0 -and $cli.stdout -match '\d+\.\d+\.\d+') "pe-revit exited $($cli.exitCode): $($cli.stderr)"
    $worker = Start-Process "$root\shims\Pe.Revit.Seat.Worker.exe" -ArgumentList '--idle-timeout-ms', '60000' -WindowStyle Hidden -PassThru
    $null = $worker.Handle
    $runtime = Wait-Until 15 'The seat worker loading .NET' {
      Need (!$worker.HasExited) "it exited $($worker.ExitCode)"
      $worker.Refresh(); ($worker.Modules | Where-Object ModuleName -eq 'coreclr.dll').FileName
    }
    Need ($runtime -like "$root\shims\*") "The seat worker runs on $runtime"
    $seat = Invoke-Sdk 'seat', 'status'
    Need ($seat.exitCode -eq 0) "seat status: $($seat | ConvertTo-Json -Depth 5 -Compress)"
    @{ version = $cli.stdout.Trim(); workerRuntime = $runtime; probeExit = $(if ($probe) { $refused.exitCode } else { 'this machine has no .NET' }) }
  } finally {
    if ($worker -and !$worker.HasExited) { $worker.Kill() }
    if (Test-Path $hidden) { Rename-Item $hidden $dotnet }
    foreach ($key in $keys) { if (Test-Path "$key-hidden") { Rename-Item "$key-hidden" 'dotnet' } }
    $saved.Keys | ForEach-Object { Set-Item "Env:$_" $saved[$_] }
  }
}

$standIn = "$work\Revit.exe"
Phase 'Revit without Pe.Tools does not block' @('installed tools', 'later releases built') {
  Add-Type -OutputAssembly $standIn -OutputType WindowsApplication -TypeDefinition @'
public static class Revit {
  public static void Main(string[] args) {
    if (args.Length == 1) System.Reflection.Assembly.LoadFrom(args[0]);
    System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);
  }
}
'@
  $revit = Start-Process $standIn -PassThru
  try {
    Start-Sleep -Seconds 1
    $preview = Invoke-Sdk 'update', 'apply', (New-UpdatePlan $version $later $next (Get-FileHash $next).Hash), '--plan'
    Need (!$revit.HasExited) 'The stand-in Revit exited'
    Need ($preview.exitCode -eq 0 -and !@($preview.diagnostics).Count) "update apply --plan: $($preview | ConvertTo-Json -Depth 6 -Compress)"
  } finally { Stop-Process -Id $revit.Id -Force -ErrorAction SilentlyContinue }
}
Phase 'Revit with Pe.Tools blocks the update' @('Revit without Pe.Tools does not block', 'later releases built') {
  $addin = "$addins\2023\Pe.App\Pe.App.dll"
  $revit = Start-Process $standIn -ArgumentList "`"$addin`"" -PassThru
  try {
    $null = Wait-Until 15 'The stand-in Revit loading Pe.Tools' { Need (!$revit.HasExited) 'it exited'; try { [IO.File]::Open($addin, 'Open', 'ReadWrite', 'None').Dispose() } catch [IO.IOException], [UnauthorizedAccessException] { $true } }
    $before = Get-Mark
    $planId = New-UpdatePlan $version $later $next (Get-FileHash $next).Hash
    $preview = Invoke-Sdk 'update', 'apply', $planId, '--plan'
    $blockers = @($preview.diagnostics)
    Need ($preview.exitCode -ne 0 -and $blockers.Count -eq 1 -and $blockers[0].code -eq 'update.revit-blocks' -and $blockers[0].detail -match '^Close Revit to update') "update apply --plan: $($preview | ConvertTo-Json -Depth 6 -Compress)"
    $request = [guid]::NewGuid().ToString()
    $apply = Invoke-Sdk 'update', 'apply', $planId, '--request-id', $request
    Need ($apply.exitCode -ne 0 -and $apply.result.state -eq 'refused' -and $apply.result.code -eq 'update.revit-blocks' -and $apply.result.detail -match '^Close Revit to update' -and !(Test-Path "$sdk\sessions\updates\$request.progress.json.msi.log")) "update apply: $($apply | ConvertTo-Json -Depth 6 -Compress)"
    $null = Invoke-Msi "/i `"$next`"" 'install-with-revit-open' 1603
    Need ((Read-Shared "$out/install-with-revit-open.log") -match 'Revit is running\. Close every Revit window and run this installer again\.') 'The installer refused without telling the user to close Revit'
    Need ((Get-Mark) -eq $before) 'A blocked update changed the installation or its host'
    @{ blocker = $blockers[0]; applyExit = $apply.exitCode; msiExit = 1603 }
  } finally { Stop-Process -Id $revit.Id -Force -ErrorAction SilentlyContinue }
}

Phase 'tampered update refused' @('later releases built', 'installer started the host') {
  $now.files = @(Add-UserFiles)
  $before = Get-Mark
  $now.tampered = Request-Update (New-UpdatePlan $version $later $next (Get-FileHash $broken).Hash)
  $record = Wait-NewUpdate $now.tampered
  Save-Update 'tampered' "$sdk\sessions\updates" $now.tampered
  Need ($record.state -eq 'failed' -and $record.code -eq 'update.download-failed') "The record says $($record.state) $($record.code) $($record.detail)"
  Need (!$record.installer -and !(Test-Path "$sdk\sessions\updates\$($now.tampered).progress.json.msi.log")) 'An installer ran on a tampered download'
  Need ((Get-Mark) -eq $before) 'A refused update changed the installation or its host'
  @{ state = $record.state; code = $record.code; detail = $record.detail }
}
Phase 'support ZIP after a tampered update' @('tampered update refused') {
  $zip = Confirm-SupportZip 'tampered' ($currentUpdate -f $now.tampered) ($currentLog -f $now.tampered) { param($texts) ($texts[0] | ConvertFrom-Json).code -eq 'update.download-failed' }
  Need (!$zip.logs.Count) 'The ZIP holds an installer log although no installer ran'
  $zip
}
Phase 'failed installer rolls back' @('later releases built', 'installer started the host') {
  $before = Read-Json "$root\state\service\host.json"
  $now.failing = Request-Update (New-UpdatePlan $version $later $broken (Get-FileHash $broken).Hash)
  $record = Wait-NewUpdate $now.failing
  Save-Update 'failing' "$sdk\sessions\updates" $now.failing
  Need ($record.state -eq 'failed' -and $record.exitCode -eq 1603) "The record says $($record.state), installer exit $($record.exitCode)"
  $claim = Wait-Host $version $before.instanceId
  $installed = Read-Tree $root
  (Read-Tree $addins 'Addins/').GetEnumerator() | ForEach-Object { $installed[$_.Key] = $_.Value }
  $different = Compare-Tree $now.expected $installed
  Need (!$different.Count) "Rollback left $($different.Count) different files: $($different | Select-Object -First 5)"
  Need (@(Get-InstalledProduct).Count -eq 1) "Rollback left $(@(Get-InstalledProduct).Count) registered products"
  @{ state = $record.state; exitCode = $record.exitCode; detail = $record.detail; host = Format-Claim $claim }
}
Phase 'support ZIP after a failed installer' @('failed installer rolls back') {
  $zip = Confirm-SupportZip 'failing' ($currentUpdate -f $now.failing) ($currentLog -f $now.failing) { param($texts) ($texts[0] | ConvertFrom-Json).exitCode -eq 1603 }
  Need ($zip.logs.Count -eq 1) 'The ZIP lacks the installer log'
  $zip
}
Phase 'candidate updates itself' @('later releases built', 'installer started the host') {
  if (!$now.files) { $now.files = @(Add-UserFiles) }
  $before = Read-Json "$root\state\service\host.json"
  $now.updated = Request-Update (New-UpdatePlan $version $later $next (Get-FileHash $next).Hash)
  $record = Wait-NewUpdate $now.updated
  Save-Update 'candidate-to-later' "$sdk\sessions\updates" $now.updated
  Need ($record.state -eq 'ok' -and $record.exitCode -in 0, 3010) "The record says $($record.state) $($record.code) $($record.detail), installer exit $($record.exitCode)"
  $claim = Wait-Host $later $before.instanceId
  Need ($record.timings.successor.instanceId -eq $claim.instanceId) 'The record names another successor than the running host'
  Confirm-UserFiles $now.files
  @{ state = $record.state; host = Format-Claim $claim; launchedAs = Confirm-ShowTray $claim }
}
Phase 'support ZIP after an update' @('candidate updates itself') {
  $zip = Confirm-SupportZip 'candidate-to-later' ($currentUpdate -f $now.updated) ($currentLog -f $now.updated) { param($texts) ($texts[0] | ConvertFrom-Json).state -eq 'ok' }
  Need ($zip.logs.Count -eq 1) 'The ZIP lacks the installer log'
  $zip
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

Phase 'upgrade from 0.7.42 by hand' @('expected files') {
  Reset-Machine 'reset-before-0.7.42'
  $null = Invoke-Msi "/i `"$($old['0.7.42'])`"" 'install-0.7.42'
  $find = { param($pattern) @(Get-ChildItem $addins -Recurse -File -ErrorAction SilentlyContinue | Where-Object Name -Match $pattern | ForEach-Object { $_.FullName.Substring($addins.Length + 1) }) }
  $stale = '^!!Pe\.Revit\.Sdk\.Bootstrap\.addin$|^Pe\.Revit\.Bridge\.addin$'
  $before = & $find $stale
  Need ($before.Count) '0.7.42 installed no bootstrap or bridge manifest, so their absence would prove nothing'
  $files = @(Add-UserFiles)
  $null = Invoke-Msi "/i `"$candidate`"" 'upgrade-from-0.7.42'
  $claim = Wait-Host $version ''
  $after = & $find $stale
  Need (!$after.Count) "Old manifests remain: $($after -join ', ')"
  $apps = & $find '^Pe\.App\.addin$'
  $wanted = @((Read-Json "$root\product.payloads.json").years | ForEach-Object { "$_\Pe.App.addin" })
  Need (!(Compare-Object $wanted $apps)) "Pe.App manifests: $($apps -join ', ')"
  Confirm-UserFiles $files
  Need (@(Get-InstalledProduct).Count -eq 1) 'Two Pe.Tools products are registered'
  @{ removed = $before; host = Format-Claim $claim }
}

Phase '0.7.47 installed' @('expected files') {
  Reset-Machine 'reset-before-0.7.47'
  $null = Invoke-Msi "/i `"$($old['0.7.47'])`"" 'install-0.7.47'
  $claim = Wait-Host '0.7.47' ''
  Format-Claim $claim
}
Phase 'foreground check catches 0.7.47' @('0.7.47 installed') {
  $starts = @(Measure-Foreground 2)
  Save-Json $starts "$out/foreground-0.7.47.json"
  Need (@($starts | Where-Object trayTookIt).Count -eq $starts.Count) "0.7.47 is known to take the keyboard, but this check saw: $($starts | ConvertTo-Json -Compress)"
  "$($starts.Count) of $($starts.Count) starts took the foreground"
}
Phase '0.7.47 updates itself to the candidate' @('0.7.47 installed', 'later releases built') {
  $before = Wait-Host '0.7.47' ''
  $files = @(Add-UserFiles)
  $retired = 'space-scenes', 'space-linked-geometry' | ForEach-Object { New-Item -ItemType Directory -Force "$root\cache\$_" }
  $retired | ForEach-Object { Set-Content "$_\old.bin" 'x' }
  $now.legacy = Request-Update (New-UpdatePlan '0.7.47' $version "$served\$(Split-Path $candidate -Leaf)" $receipt.sha256 -Old)
  $receipts = "$sdk\sessions\receipts\_update"
  try {
    $legs = Wait-Until 240 'The 0.7.47 updater finishing' {
      $rows = @(Get-ChildItem "$receipts\$($now.legacy).*.legs\*.json" | Sort-Object Name | ForEach-Object { Read-Json $_.FullName })
      Need (@($rows | Where-Object { $_.name -in 'done', 'failure' }).Count) "its steps so far: $($rows.name -join ', ')"
      $rows
    }
  } finally { Save-Update '0.7.47-to-candidate' $receipts $now.legacy }
  $verdict = @{}; $legs | ForEach-Object { $verdict[$_.name] = $_ }
  Need ($verdict.install.status -eq 'ok' -and $verdict.install.exitCode -in 0, 3010 -and $verdict.successor.status -eq 'ok' -and $verdict.done.status -eq 'ok') "The updater recorded: $($legs | ConvertTo-Json -Depth 5 -Compress)"
  $claim = Wait-Host $version $before.instanceId
  $line = [regex]::Match((Read-Shared (Get-ChildItem "$receipts\$($now.legacy).*.msi.log").FullName), 'Command Line: .*').Value.Trim()
  Need ($line -match '\bMSIFASTINSTALL=6\b' -and $line -match '\bPE_SUPPRESS_START=1\b') "The installer log says: $line"
  Confirm-UserFiles $files
  $null = Wait-Until 30 'The retired Space caches being deleted' { !@($retired | Where-Object { Test-Path $_ }).Count }
  Need (@(Get-InstalledProduct).Count -eq 1) 'Two Pe.Tools products are registered'
  @{ msi = $line; host = Format-Claim $claim; launchedAs = Confirm-ShowTray $claim; legs = @($legs | ForEach-Object { "$($_.name)=$($_.status)" }) }
}
Phase 'support ZIP after the 0.7.47 update' @('0.7.47 updates itself to the candidate') {
  $files = "^sdk/sessions/receipts/_update/$($now.legacy)\..*"
  $zip = Confirm-SupportZip '0.7.47-to-candidate' "$files\.legs/\d+\.json(\.tail)?`$" "$files\.msi\.log(\.tail)?`$" { param($texts) @($texts | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.name -eq 'install' -and $_.status -eq 'ok' }).Count }
  Need ($zip.logs.Count -eq 1) 'The ZIP lacks the installer log'
  $zip
}
Phase 'a candidate window still fails' @('0.7.47 updates itself to the candidate') -ExpectWindow {
  $older = @($windows | Where-Object owner -eq 'old')
  Need ($older.Count) '0.7.47 opened no console window, so this run cannot show that its windows are kept apart'
  $console = Start-Process "$root\bin\runtime\node.exe" -ArgumentList '-e', '"setTimeout(()=>{},20000)"' -PassThru
  try {
    $seen = Wait-Until 15 'The candidate window being recorded' { @(Read-ShownWindows 'deliberate candidate window')[0] }
    Need ($seen.owner -eq 'candidate') "The deliberate candidate window was attributed to: $($seen.owner)"
  } finally { Stop-Process -Id $console.Id -ErrorAction SilentlyContinue }
  @{ fromOldVersions = $older.Count; deliberate = $seen }
}

[PeWindows]::StopEvents()
if ($now.server) { Stop-Process -Id $now.server -Force -ErrorAction SilentlyContinue }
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
