# Shared by Lifecycle.ps1 and Check.ps1. Lifecycle.ps1 sets $local, $roaming, $root, $addins, $sdk, $work, $out and $now.
function Need([bool]$Value, [string]$Message) { if (!$Value) { throw $Message } }
function Save-Json($Value, [string]$Path) { ConvertTo-Json -InputObject $Value -Depth 12 | Set-Content -LiteralPath $Path -Encoding UTF8 }
function Read-Shared([string]$Path) {
  # Share delete so an updater's atomic replace never fails because this script is reading.
  $stream = [IO.File]::Open($Path, 'Open', 'Read', [IO.FileShare]'ReadWrite, Delete')
  try { [IO.StreamReader]::new($stream).ReadToEnd() } finally { $stream.Dispose() }
}
function Read-Json([string]$Path) { Read-Shared $Path | ConvertFrom-Json }
function Wait-Until([int]$Seconds, [string]$What, [scriptblock]$Test) {
  $deadline = [datetime]::UtcNow.AddSeconds($Seconds); $last = 'no answer'
  do {
    try { $value = & $Test; if ($value) { return $value } } catch { $last = $_.Exception.Message }
    Start-Sleep -Milliseconds 300
  } while ([datetime]::UtcNow -lt $deadline)
  throw "$What did not happen in $Seconds seconds: $last"
}

# Later phases still run after a failure. A phase whose needs did not pass reports "not run", never a pass.
function Phase([string]$Name, [string[]]$Needs, [scriptblock]$Body, [switch]$ExpectWindow) {
  $seen = $windows.Count
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $row = [ordered]@{ name = $Name; status = 'not run'; seconds = 0; detail = $null }
  $missing = @($Needs | Where-Object { $_ -and $_ -notin @($phases | Where-Object status -eq 'passed').name })
  if ($missing.Count) { $row.detail = "Needs: $($missing -join ', ')" }
  else {
    try { $row.detail = & $Body; $row.status = 'passed' } catch { $row.status = 'failed'; $row.detail = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))" }
    $null = Read-ShownWindows $Name
    $opened = @($windows | Select-Object -Skip $seen | Where-Object owner -ne 'old')
    if ([bool]$opened.Count -ne [bool]$ExpectWindow) {
      $row.status = 'failed'
      $row.detail = @{ result = $row.detail; consoleWindows = @($opened | ForEach-Object title) }
    }
  }
  $row.seconds = [math]::Round($watch.Elapsed.TotalSeconds, 1)
  $phases.Add([pscustomobject]$row)
  Save-Json $phases.ToArray() "$out/phases.json"
  Write-Host ('{0,-42} {1,-8} {2,6}s  {3}' -f $Name, $row.status, $row.seconds, $(if ($row.status -ne 'passed') { $row.detail | ConvertTo-Json -Compress -Depth 5 }))
}

# Files below the install root belong to whichever version was installed when the window opened. A window that
# msiexec opened belongs to the package that contains its exact command. Anything unclear counts against the candidate.
function Get-WindowOwner($Event, [string]$InstallRoot, [string[]]$OldVersions, $Commands) {
  $chain = @($Event.Ancestry | Where-Object { $_.Executable })
  if (@($chain | Where-Object { $_.Executable -like "$InstallRoot\*" }).Count) {
    if ($Event.InstalledVersion -in $OldVersions) { return 'old' }
    return 'candidate'
  }
  if (!@($chain | Where-Object { [IO.Path]::GetFileName($_.Executable) -eq 'msiexec.exe' }).Count) { return $null }
  $ran = { param($set) @($set | Where-Object { $command = $_; @($chain | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($command) }).Count }).Count -gt 0 }
  $old = & $ran $Commands.old; $new = & $ran $Commands.candidate
  if ($old -and !$new) { return 'old' }
  if ($new -and !$old) { return 'candidate' }
  return 'unattributed'
}
function Read-ShownWindows([string]$During) {
  Start-Sleep -Milliseconds 300
  $shown = @([PeWindows]::DrainEvents() | ForEach-Object {
      $owner = Get-WindowOwner $_ $root $oldVersions $installerCommands
      if ($owner) { [pscustomobject]@{ during = $During; owner = $owner; installedVersion = $_.InstalledVersion; atUtc = $_.AtUtc; title = $_.Window.Title; startedBy = @($_.Ancestry | ForEach-Object Executable) } }
    })
  $shown | ForEach-Object { $windows.Add($_) }
  Save-Json $windows.ToArray() "$out/windows.json"
  return $shown
}

function Join-Arguments([string[]]$Arguments) {
  ($Arguments | ForEach-Object { if ($_ -match '[\s"]' -or !$_) { '"' + $_.Replace('"', '\"') + '"' } else { $_ } }) -join ' '
}
function Invoke-Tool([string]$File, [string[]]$Arguments, [byte[]]$Stdin, [int]$Seconds = 120) {
  $start = [Diagnostics.ProcessStartInfo]::new($File, (Join-Arguments $Arguments))
  $start.UseShellExecute = $false; $start.CreateNoWindow = $true; $start.WorkingDirectory = $work
  $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = [Text.Encoding]::UTF8
  $process = [Diagnostics.Process]::Start($start)
  $output = $process.StandardOutput.ReadToEndAsync(); $errors = $process.StandardError.ReadToEndAsync()
  if ($Stdin) { $process.StandardInput.BaseStream.Write($Stdin, 0, $Stdin.Length) }
  $process.StandardInput.Close()
  if (!$process.WaitForExit($Seconds * 1000)) { $process.Kill(); throw "$(Split-Path $File -Leaf) $($Arguments -join ' ') exceeded $Seconds seconds" }
  return [pscustomobject]@{ exitCode = $process.ExitCode; stdout = $output.Result; stderr = $errors.Result }
}
function Invoke-Sdk([string[]]$Arguments) {
  $run = Invoke-Tool "$root\shims\pe-revit.exe" ($Arguments + '--json')
  Need ($run.stdout.Trim().StartsWith('{')) "pe-revit $($Arguments -join ' ') exited $($run.exitCode) without JSON: $($run.stdout) $($run.stderr)"
  return $run.stdout | ConvertFrom-Json
}

function Invoke-Msi([string]$Arguments, [string]$Name, [int[]]$Expect = @(0, 3010)) {
  # Windows Installer writes its log to the local disk, then the evidence folder gets a copy. Sandbox maps that folder.
  $log = "$work\$Name.log"
  $process = Start-Process msiexec.exe -ArgumentList "$Arguments /qn /norestart /l*v `"$log`"" -PassThru
  $null = $process.Handle
  Need $process.WaitForExit(600000) "$Name exceeded 10 minutes"
  Copy-Item -LiteralPath $log -Destination "$out/$Name.log"
  Need ($process.ExitCode -in $Expect) "$Name exited $($process.ExitCode), expected $($Expect -join ' or ')"
  return @{ exitCode = $process.ExitCode }
}
function Get-InstalledProduct {
  @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -like 'Pe.Tools*' -and $_.PSChildName -like '{*}' })
}
function Uninstall-Product([string]$Name) {
  $product = @(Get-InstalledProduct)
  Need ($product.Count -eq 1) "Found $($product.Count) installed Pe.Tools products, expected one"
  return Invoke-Msi "/x $($product[0].PSChildName)" $Name
}
function Reset-Machine([string]$Name) {
  Get-InstalledProduct | ForEach-Object { $null = Invoke-Msi "/x $($_.PSChildName)" $Name }
  Get-Process Pe.Host, Pe.Host.Tray, Revit -ErrorAction SilentlyContinue | Stop-Process -Force
  Wait-Until 20 'Removing the previous install' {
    foreach ($path in $root, $sdk, $addins) { if (Test-Path $path) { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop } }
    $true
  } | Out-Null
}

function Read-Status($Claim) {
  Invoke-RestMethod "http://127.0.0.1:$($Claim.port)/host/status" -Headers @{ 'X-Pe-Service-Token' = $Claim.token } -TimeoutSec 5
}
function Wait-Host([string]$Version, [string]$NotInstance) {
  Wait-Until 90 "Host $Version ready" {
    $claim = Read-Json "$root\state\service\host.json"
    if ($claim.token) { $null = $secrets.Add($claim.token) }
    $status = Read-Status $claim
    Need ($claim.version -eq $Version -and $claim.instanceId -ne $NotInstance -and $status.processId -eq $claim.pid) "host.json names $($claim.version), instance $($claim.instanceId)"
    $claim
  }
}
function Format-Claim($Claim) { @{ version = $Claim.version; pid = $Claim.pid; instanceId = $Claim.instanceId; port = $Claim.port } }
function Get-Mark {
  $claim = Read-Json "$root\state\service\host.json"
  $null = Read-Status $claim
  "$((Read-Json "$root\product.payloads.json").version)|$($claim.instanceId)|$(@(Get-InstalledProduct).PSChildName -join ',')|$((Get-FileHash "$root\bin\host\Pe.Host.exe").Hash)"
}

function Read-Tree([string]$Directory, [string]$Prefix = '') {
  $files = @{}
  if (!(Test-Path $Directory)) { return $files }
  $base = (Get-Item -LiteralPath $Directory).FullName.TrimEnd('\') + '\'
  foreach ($file in Get-ChildItem -LiteralPath $base -Recurse -File -Force) {
    $path = $file.FullName.Substring($base.Length).Replace('\', '/')
    if (!$Prefix -and $path -match '^(state|logs|cache|scratch|tray-webview)/|^tray-(cache-version|resume)-installed\.json$') { continue }
    $files[$Prefix + $path] = (Get-FileHash -LiteralPath $file.FullName).Hash
  }
  return $files
}
function Compare-Tree($Expected, $Installed) {
  @(@($Expected.Keys) + @($Installed.Keys) | Sort-Object -Unique | Where-Object { $Expected[$_] -ne $Installed[$_] })
}
function Get-RequiredFiles($Manifest) {
  foreach ($payload in $Manifest.payloads) {
    switch ($payload.type) {
      'VersionedApp' { "bin/$($payload.name)/$($payload.entry)" }
      'PathShim' { "shims/$($payload.name).exe" }
      'Cli' { "shims/$($payload.name).exe"; 'shims/Pe.Revit.Seat.Worker.exe' }
      'VersionedAddin' { foreach ($year in $Manifest.years) { "Addins/$year/$($payload.name).addin"; "Addins/$year/$($payload.name)/$($payload.name).dll" } }
      default { throw "Unknown payload type $($payload.type): say which files it installs" }
    }
  }
  $Manifest.release.smokePaths | Where-Object { $_ -like 'app/*' } | ForEach-Object { $_.Substring(4) }
}

# Everything outside the product's own folders that an install may touch, by name.
function Get-Footprint {
  $names = foreach ($folder in $local, $roaming, "$local\Programs", "$roaming\Autodesk", $root, $addins, [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('DesktopDirectory')) {
    Get-ChildItem -LiteralPath $folder -Force -ErrorAction SilentlyContinue | ForEach-Object FullName
  }
  $names += foreach ($key in 'HKCU:\Software', 'HKCU:\Software\Positive Energy') { Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue | ForEach-Object Name }
  # Windows registers its Store apps here at any moment, so only a class that names this product counts.
  $names += Get-ChildItem 'HKCU:\Software\Classes' -ErrorAction SilentlyContinue |
    Where-Object { "$($_.PSChildName) $((Get-ItemProperty -LiteralPath "$($_.PSPath)\shell\open\command" -ErrorAction SilentlyContinue).'(default)')" -match '\bpe\.|\bpea\b|Positive Energy' } | ForEach-Object Name
  return $names
}
function Select-Leftover([string[]]$Before, [string[]]$After) {
  # Windows makes Publishers for its Store apps. Support needs the state, logs and update records after an uninstall. The tray's WebView profile is the user's.
  $kept = @($root, (Split-Path $root), $sdk, "$local\Publishers") + @('state', 'logs', 'cache', 'tray-webview', 'tray-cache-version-installed.json', 'tray-resume-installed.json' | ForEach-Object { "$root\$_" })
  @($After | Where-Object { $_ -and $_ -notin $Before -and $_ -notin $kept })
}
function Read-Profile {
  @{
    path = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_.TrimEnd('\') -eq "$root\shims" }).Count
    autostart = [Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run', 'Pe.Tools', $null)
    shortcuts = @(foreach ($folder in 'DesktopDirectory', 'Programs') { Get-ChildItem ([Environment]::GetFolderPath($folder)) -Recurse -Filter 'Pe.Tools*.lnk' | ForEach-Object FullName })
  }
}
function Add-UserFiles {
  foreach ($folder in 'state', 'logs', 'cache') {
    $null = New-Item -ItemType Directory -Force "$root\$folder"
    $path = "$root\$folder\proof-$([guid]::NewGuid().ToString('N')).txt"
    [guid]::NewGuid().ToString() | Set-Content -LiteralPath $path
    @{ path = $path; hash = (Get-FileHash -LiteralPath $path).Hash }
  }
}
function Confirm-UserFiles($Files) {
  $lost = @($Files | Where-Object { !(Test-Path -LiteralPath $_.path) -or (Get-FileHash -LiteralPath $_.path).Hash -ne $_.hash })
  Need ($Files.Count -eq 3 -and !$lost.Count) "User files changed or lost: $($lost.path -join ', ')"
}

function New-UpdatePlan([string]$Current, [string]$Latest, [string]$Msi, [string]$Digest, [switch]$Old) {
  $url = "http://127.0.0.1:$($now.port)"
  $plan = [ordered]@{
    planId = [guid]::NewGuid().ToString(); observedAtUtc = [datetime]::UtcNow.ToString('o')
    product = 'Pe.Tools'; current = $Current; latest = $Latest; available = $true
    msi = @{ name = (Split-Path $Msi -Leaf); url = "$url/$(Split-Path $Msi -Leaf)"; digest = "sha256:$($Digest.ToLowerInvariant())"; size = (Get-Item $Msi).Length }
    feed = "$url/staged"; installedRoot = $root; blockers = @()
  }
  if ($Old) {
    # Only the shipped 0.7.43 to 0.7.47 updaters plan Revit restarts.
    $plan.revits = @(); $plan.effects = @{ close = @(); reopen = @(); restartYears = @() }; $plan.quiet = $true
  }
  $null = New-Item -ItemType Directory -Force "$sdk\sessions\updates"
  [IO.File]::WriteAllText("$sdk\sessions\updates\$($plan.planId).plan.json", ($plan | ConvertTo-Json -Depth 10))
  return $plan.planId
}
# Asks the running host to update, as its Update button does, and returns the request it admitted.
function Request-Update([string]$PlanId) {
  $claim = Read-Json "$root\state\service\host.json"
  $context = (Read-Shared "$root\state\service\host.context").Trim()
  $null = $secrets.Add($context)
  Wait-Until 60 'The host admitting the update' {
    $refusal = 'no refusal'
    try {
      $null = Invoke-WebRequest "http://127.0.0.1:$($claim.port)/host/update" -Method Post -Headers @{ 'x-pe-context' = $context } -ContentType 'application/json' `
        -Body "{`"planId`":`"$PlanId`"}" -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180
    } catch [Net.WebException] {
      # The host may stop for the installer before it finishes answering. Its admission record is already on disk.
      $refusal = "$($_.Exception.Message) $($_.ErrorDetails.Message)"
      "$([datetime]::UtcNow.ToString('o')) $PlanId $refusal" | Add-Content "$out/update-answers.txt"
    }
    $admission = Read-Json "$root\state\host-update.json"
    Need ($admission.planId -eq $PlanId) $refusal
    $admission.requestId
  }
}
function Wait-NewUpdate([string]$RequestId) {
  $path = "$sdk\sessions\updates\$RequestId.progress.json"
  Wait-Until 300 'The update finishing' { $record = Read-Json $path; if ($record.state -ne 'running') { $record } }
}
function Save-Update([string]$Name, [string]$Directory, [string]$RequestId) {
  $target = New-Item -ItemType Directory -Force "$out/updates/$Name"
  Copy-Item "$Directory\$RequestId*" -Destination $target.FullName -Recurse
}
function Confirm-ShowTray($Claim) {
  $command = (Get-CimInstance Win32_Process -Filter "ProcessId=$($Claim.pid)").CommandLine
  Need ($command -match 'Pe\.Host\.exe"? +--show-tray *$') "The updater started the host as: $command"
  return $command
}

# The support ZIP a user sends must hold this update's record and, if an installer ran, its log. It must never hold a token.
function Confirm-SupportZip([string]$Name, [string]$Record, [string]$Log, [scriptblock]$Judge) {
  $folder = (New-Item -ItemType Directory -Force "$out/support/$Name").FullName
  $run = Invoke-Tool "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\..\diagnostics\Export-PeDiagnostics.ps1", '-Destination', $folder)
  Need ($run.exitCode -eq 0) "The export exited $($run.exitCode): $($run.stderr)"
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $null = $secrets.Add((Read-Json "$root\state\service\host.json").token)
  $archive = [IO.Compression.ZipFile]::OpenRead((Get-ChildItem $folder -Filter *.zip).FullName)
  try {
    $entries = @($archive.Entries | Where-Object Length -gt 0)
    Save-Json @($entries.FullName) "$folder/entries.json"
    $read = { param($entry) $reader = [IO.StreamReader]::new($entry.Open()); try { $reader.ReadToEnd() } finally { $reader.Dispose() } }
    $leaks = @($entries | Where-Object { $text = & $read $_; @($secrets | Where-Object { $text.Contains($_) }).Count })
    if ($leaks.Count) { $archive.Dispose(); Get-ChildItem $folder -Exclude entries.json | Remove-Item -Force; throw "Removed a support ZIP that held a service token in: $($leaks.FullName -join ', ')" }
    $found = @($entries | Where-Object FullName -Match $Record)
    Need ($found.Count -gt 0) "No update record matches $Record among $($entries.Count) entries"
    $texts = @($found | ForEach-Object { & $read $_ })
    Need (& $Judge $texts) 'The update record in the ZIP does not tell what happened'
    $logs = @($entries | Where-Object FullName -Match $Log)
    return @{ records = @($found.FullName); logs = @($logs | ForEach-Object FullName) }
  } finally { $archive.Dispose() }
}
