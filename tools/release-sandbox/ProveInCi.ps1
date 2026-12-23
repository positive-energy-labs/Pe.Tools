# Runs the shipped MSI through a real user's life on a throwaway Windows machine without Revit:
# install the released version, upgrade it while running, use it, uninstall, then install fresh.
# It replaces the machine's Pe.Tools install, so it refuses to run outside CI.
param(
  [Parameter(Mandatory)][string]$PreviousDirectory,
  [Parameter(Mandatory)][version]$PreviousVersion,
  [Parameter(Mandatory)][string]$CandidateDirectory,
  [Parameter(Mandatory)][version]$CandidateVersion,
  [Parameter(Mandatory)][string]$Output,
  [int]$QuietSeconds = 30
)
if (!$env:CI) { throw 'ProveInCi.ps1 installs and uninstalls Pe.Tools. Use sandbox.py on a real machine.' }
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$out = (New-Item -ItemType Directory -Force $Output).FullName
$root = Join-Path $env:LOCALAPPDATA 'Positive Energy\Pe.Tools'
$addins = Join-Path $env:APPDATA 'Autodesk\Revit\Addins'
$phases = [Collections.Generic.List[object]]::new()

function Phase([string]$Name, [scriptblock]$Body) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $row = [ordered]@{ name = $Name; ok = $false; seconds = 0; detail = $null }
  try { $row.detail = & $Body; $row.ok = $true } catch { $row.detail = $_.Exception.Message }
  $row.seconds = [math]::Round($watch.Elapsed.TotalSeconds, 1)
  $phases.Add([pscustomobject]$row)
  $phases | ConvertTo-Json -Depth 8 | Set-Content "$out/phases.json"
  Write-Host ("{0,-28} {1,-5} {2,7}s" -f $Name, $row.ok, $row.seconds)
  return $row.ok
}
function Need([bool]$Value, [string]$Message) { if (!$Value) { throw $Message } }
function Run-Msi([string]$Arguments, [string]$Name) {
  $log = "$out/$Name.log"
  $process = Start-Process msiexec.exe -ArgumentList "$Arguments /qn /norestart /l*v `"$log`"" -PassThru
  $null = $process.Handle
  Need $process.WaitForExit(600000) "$Name exceeded 10 minutes"
  # The Sandbox loses 120 s between these two lines in every MSI operation.
  $lines = @(Get-Content $log | Select-String 'SOFTWARE RESTRICTION POLICY' | Select-Object -First 2)
  $times = @($lines | ForEach-Object { if ($_.Line -match '\[(\d\d:\d\d:\d\d):(\d{3})\]') { [timespan]"$($Matches[1]).$($Matches[2])" } })
  $gap = if ($times.Count -eq 2) { ($times[1] - $times[0]).TotalSeconds } else { $null }
  Need ($process.ExitCode -in 0, 3010) "$Name exited $($process.ExitCode)"
  return @{ exitCode = $process.ExitCode; trustCheckSeconds = $gap }
}
$windows = [Collections.Generic.List[object]]::new()
function Read-ShownWindows([string]$During) {
  Start-Sleep -Milliseconds 500
  $shown = @([PeConsoleObserver]::DrainEvents() | Where-Object { $_.Window.Displayed } | ForEach-Object {
      $chain = @($_.Ancestry | ForEach-Object Executable | Where-Object { $_ })
      if (@($chain | Where-Object { $_ -like "$root\*" -or (Split-Path $_ -Leaf) -eq 'msiexec.exe' }).Count) {
        [pscustomobject]@{ during = $During; atUtc = $_.AtUtc; title = $_.Window.Title; startedBy = $chain }
      }
    })
  $shown | ForEach-Object { $windows.Add($_) }
  ConvertTo-Json -InputObject $windows.ToArray() -Depth 5 | Set-Content "$out/windows.json"
  return , $shown
}
function Read-Tree([string]$Directory, [string]$Prefix = '') {
  $files = @{}
  if (!(Test-Path $Directory)) { return $files }
  foreach ($file in Get-ChildItem $Directory -Recurse -File -Force) {
    $path = [IO.Path]::GetRelativePath($Directory, $file.FullName).Replace('\', '/')
    if (!$Prefix -and $path -match '^(state|logs|cache|scratch|tray-webview)/|^tray-cache-version-installed\.json$') { continue }
    $files[$Prefix + $path] = (Get-FileHash $file.FullName).Hash
  }
  return $files
}
function Wait-Host([string]$Version, [string]$NotInstance) {
  $deadline = [datetime]::UtcNow.AddSeconds(90)
  $last = 'no claim'
  do {
    try {
      $claim = Get-Content "$root/state/service/host.json" -Raw | ConvertFrom-Json
      $status = Invoke-RestMethod "http://127.0.0.1:$($claim.port)/host/status" -Headers @{ 'x-pe-runtime-service' = 'host' } -TimeoutSec 5
      Need ($claim.version -eq $Version -and $claim.instanceId -ne $NotInstance -and $status.processId -eq $claim.pid) 'Old or mismatched host'
      return $claim
    } catch { $last = $_.Exception.Message; Start-Sleep -Milliseconds 500 }
  } while ([datetime]::UtcNow -lt $deadline)
  throw "Host $Version not ready: $last"
}
function Start-HostIfMissing {
  if (Get-Process Pe.Host -ErrorAction SilentlyContinue) { return $false }
  Start-Process "$root/bin/host/Pe.Host.exe" -ArgumentList '--open' -WindowStyle Hidden
  return $true
}

# Windows Terminal retitles consoles and hosts them elsewhere; the observer needs the classic console.
$startup = 'HKCU:\Console\%%Startup'
$null = New-Item $startup -Force
foreach ($name in 'DelegationConsole', 'DelegationTerminal') {
  Set-ItemProperty -LiteralPath $startup -Name $name -Value '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}'
}
Add-Type -Path "$PSScriptRoot/Windows.cs"
$previous = (Get-ChildItem $PreviousDirectory -Recurse -Filter '*.msi').FullName
$candidate = (Get-ChildItem $CandidateDirectory -Recurse -Filter '*.msi').FullName

$null = Phase 'machine facts' {
  $policy = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue
  $webView = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  Add-Type -AssemblyName System.Windows.Forms
  @{
    os = (Get-CimInstance Win32_OperatingSystem).Caption
    build = [Environment]::OSVersion.Version.ToString()
    smartAppControlState = $policy.VerifiedAndReputablePolicyState
    sessionId = (Get-Process -Id $PID).SessionId
    userInteractive = [Environment]::UserInteractive
    explorer = @(Get-Process explorer -ErrorAction SilentlyContinue).Count
    screen = [Windows.Forms.SystemInformation]::VirtualScreen.ToString()
    webView2 = (Get-ItemProperty $webView -ErrorAction SilentlyContinue).pv
    vcRuntime = (Get-Item "$env:WINDIR/System32/vcruntime140.dll" -ErrorAction SilentlyContinue).VersionInfo.FileVersion
    revitInstalled = Test-Path 'C:\Program Files\Autodesk'
  }
}
$null = Phase 'exact candidate bytes' {
  $hash = (Get-FileHash $candidate).Hash.ToLowerInvariant()
  $listed = Get-Content (Get-ChildItem $CandidateDirectory -Recurse -Filter SHA256SUMS).FullName
  Need ("$hash  $(Split-Path $candidate -Leaf)" -in $listed) "Candidate $hash is not in SHA256SUMS"
  $hash
}
$null = Phase 'watcher sees a console' {
  [PeConsoleObserver]::StartEvents()
  # Judge the recorded event: with no keyboard attached the console can close before anyone looks for it.
  $console = Start-Process cmd.exe -ArgumentList '/c pause' -PassThru
  $seen = @()
  $deadline = [datetime]::UtcNow.AddSeconds(15)
  while (!$seen.Count -and [datetime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
    $seen = @([PeConsoleObserver]::DrainEvents() | Where-Object { $_.Window.Displayed -and $console.Id -in $_.Ancestry.Pid })
  }
  Stop-Process -Id $console.Id -ErrorAction SilentlyContinue
  Need ($seen.Count -gt 0) 'The watcher missed a visible console, so its silence proves nothing'
}
$image = "$env:RUNNER_TEMP\image"
$null = Phase 'extract expected files' {
  Run-Msi "/a `"$candidate`" TARGETDIR=`"$image`" LocalAppDataFolder=`"$image\LocalApp`" AppDataFolder=`"$image\AppData`"" 'extract'
}
$script:before = $null
$script:previousShows = 0
$null = Phase 'install previous' {
  $result = Run-Msi "/i `"$previous`"" 'install-previous'
  $script:previousShows = (Read-ShownWindows 'install previous').Count
  $result
}
$null = Phase 'previous host ready' {
  $started = Start-HostIfMissing
  $script:before = Wait-Host $PreviousVersion ''
  $script:previousShows += (Read-ShownWindows 'previous version').Count
  @{ startedByProof = $started; pid = $script:before.pid }
}
$null = Phase 'upgrade with host running' {
  $result = Run-Msi "/i `"$candidate`"" 'upgrade'
  $shown = Read-ShownWindows 'upgrade'
  # The upgrade also runs the previous version's own uninstall, whose windows this build cannot fix.
  Need (!$shown.Count -or $script:previousShows) "$($shown.Count) console windows appeared: $($shown.title -join ', ')"
  $result
}
$null = Phase 'successor host ready' {
  Start-Sleep -Seconds 3
  $started = Start-HostIfMissing
  $script:after = Wait-Host $CandidateVersion $script:before.instanceId
  @{ startedByProof = $started; pid = $script:after.pid }
}
$null = Phase 'installed files match MSI' {
  $expected = Read-Tree "$image\LocalApp\Positive Energy\Pe.Tools"
  (Read-Tree "$image\AppData\Autodesk\Revit\Addins" 'Addins/').GetEnumerator() | ForEach-Object { $expected[$_.Key] = $_.Value }
  $installed = Read-Tree $root
  (Read-Tree $addins 'Addins/').GetEnumerator() | ForEach-Object { $installed[$_.Key] = $_.Value }
  $different = @(@($expected.Keys) + @($installed.Keys) | Sort-Object -Unique | Where-Object { $expected[$_] -ne $installed[$_] })
  $different | Set-Content "$out/different-files.txt"
  Need ($expected.Count -gt 100 -and !$different.Count) "$($different.Count) of $($expected.Count) files differ"
  $expected.Count
}
$null = Phase 'tray window shown' {
  $link = @(Get-ChildItem ([Environment]::GetFolderPath('Programs')) -Recurse -Filter 'Pe.Tools Tray.lnk')
  Need ($link.Count -eq 1) "Found $($link.Count) tray shortcuts"
  Start-Process $link[0].FullName
  $deadline = [datetime]::UtcNow.AddSeconds(60)
  do {
    Start-Sleep -Milliseconds 500
    $trays = @(Get-Process Pe.Host.Tray -ErrorAction SilentlyContinue).Id
    $shown = @([PeConsoleObserver]::ReadDisplayedWindows('Pe.Tools') | Where-Object { $_.Pid -in $trays })
  } while (!$shown.Count -and [datetime]::UtcNow -lt $deadline)
  Need ($shown.Count -eq 1) "Displayed tray windows: $($shown.Count)"
  Start-Sleep -Seconds 5
  $shown[0]
}
$null = Phase 'desktop picture' {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $screen = [Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($screen.X, $screen.Y, 0, 0, $screen.Size)
  $bitmap.Save("$out/desktop.png")
  $graphics.Dispose(); $bitmap.Dispose()
}
$null = Phase 'installed browser drive' {
  $node = "$root/bin/runtime/node.exe"
  $pea = "$root/bin/pea/main.mjs"
  function Pea { $text = & $node $pea browser @args; Need ($LASTEXITCODE -eq 0) "pea browser $($args[0]) exited $LASTEXITCODE"; $text | Out-String | ConvertFrom-Json }
  $session = Pea launch --headless --viewport 1440x900
  try {
    $page = @(Pea targets $session.id | Where-Object type -eq 'page')[0]
    @{ url = "http://127.0.0.1:$($script:after.port)/settings" } | ConvertTo-Json | Set-Content "$out/navigate.json"
    $null = Pea $session.id Page.navigate --target $page.id --params-file "$out/navigate.json"
    @{ expression = 'JSON.stringify({ href: location.href, ready: document.readyState, text: (document.body?.innerText || "").trim().slice(0, 500) })'; returnByValue = $true } | ConvertTo-Json | Set-Content "$out/read.json"
    $deadline = [datetime]::UtcNow.AddSeconds(30)
    do {
      Start-Sleep -Milliseconds 300
      $state = (Pea $session.id Runtime.evaluate --target $page.id --params-file "$out/read.json").result.value | ConvertFrom-Json
    } while (($state.ready -ne 'complete' -or $state.text.Length -le 20) -and [datetime]::UtcNow -lt $deadline)
    $null = Pea $session.id shot --target $page.id --out "$out/settings.png"
    Need ($state.text.Length -gt 20) 'Settings page stayed empty'
    $state
  } finally { $null = Pea stop $session.id }
}
$null = Phase 'quiet, no console windows' {
  Start-Sleep -Seconds $QuietSeconds
  $stable = Wait-Host $CandidateVersion $script:before.instanceId
  Need ($stable.instanceId -eq $script:after.instanceId) 'Host restarted while idle'
  $shown = Read-ShownWindows 'use'
  Need (!$shown.Count) "$($shown.Count) console windows appeared: $($shown.title -join ', ')"
}
$null = Phase 'uninstall' {
  $keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  $product = @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Pe.Tools*' -and $_.PSChildName -like '{*}' })
  Need ($product.Count -eq 1) "Found $($product.Count) installed Pe.Tools products, expected only the upgrade"
  $result = Run-Msi "/x $($product[0].PSChildName)" 'uninstall'
  Need (!(Test-Path "$root/bin/host/Pe.Host.exe")) 'Host executable remained'
  Need (!@(Get-ChildItem $addins -Recurse -Filter 'Pe.App.addin' -ErrorAction SilentlyContinue).Count) 'Revit add-in remained'
  Need (!@(Get-Process Pe.Host, Pe.Host.Tray -ErrorAction SilentlyContinue).Count) 'Host or tray still running'
  Get-ChildItem $root -Force -Name -ErrorAction SilentlyContinue | Set-Content "$out/left-after-uninstall.txt"
  $shown = Read-ShownWindows 'uninstall'
  Need (!$shown.Count) "$($shown.Count) console windows appeared: $($shown.title -join ', ')"
  $result
}
$null = Phase 'fresh install' {
  $result = Run-Msi "/i `"$candidate`"" 'fresh-install'
  $null = Start-HostIfMissing
  $null = Wait-Host $CandidateVersion ''
  $shown = Read-ShownWindows 'fresh install'
  Need (!$shown.Count) "$($shown.Count) console windows appeared: $($shown.title -join ', ')"
  $result
}
[PeConsoleObserver]::StopEvents()
if (Test-Path "$root/logs") { Copy-Item "$root/logs" "$out/product-logs" -Recurse }

"| Phase | Passed | Seconds |`n|---|---|---|" >> $env:GITHUB_STEP_SUMMARY
$phases | ForEach-Object { "| $($_.name) | $($_.ok) | $($_.seconds) |" } >> $env:GITHUB_STEP_SUMMARY
$failed = @($phases | Where-Object { !$_.ok })
if ($failed.Count) { throw "Failed: $($failed.name -join ', ')" }
