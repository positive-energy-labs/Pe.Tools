<#
.SYNOPSIS
  Collects everything useful for debugging Pe.Tools on this machine into one redacted zip on the firm drive.

.DESCRIPTION
  Read-only toward the product: it copies files, reads the local host's HTTP status routes and the Windows
  event log, and never stops, starts, updates or uninstalls anything. The staged archive must
  pass an exact-value audit before publication.

  Deployment: copy Export-PeDiagnostics.ps1, Export-Privacy.ps1, Export-KnownSecrets.ps1 and
  Export-Sqlite.ps1 into the firm home's Pods/pe-diagnostics/tools folder.

  Windows PowerShell 5.1 compatible. Run:
    powershell -NoProfile -ExecutionPolicy Bypass -File "<this file>"
  Optional: -Destination <folder> (default: the firm home's Diagnostics folder), -Days <n> (default 7).
#>
param(
  [string]$Destination,
  [int]$Days = 7,
  # A text file (log) larger than this keeps only its newest bytes.
  [ValidateRange(1024, 67108864)][long]$MaxFileBytes = 40MB,
  # A binary file (a chat attachment, a PDF, a SQLite db) larger than this is listed, not copied.
  [ValidateRange(1024, 268435456)][long]$MaxBinaryBytes = 250MB,
  [ValidateRange(1024, 67108864)][long]$MaxFullTextBytes = 64MB,
  [string]$FixtureRoot
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'Export-Privacy.ps1')
. (Join-Path $PSScriptRoot 'Export-KnownSecrets.ps1')
. (Join-Path $PSScriptRoot 'Export-Sqlite.ps1')
$started = Get-Date
$since = $started.AddDays(-$Days)
$stamp = $started.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$who = ($env:USERNAME + '-' + $env:COMPUTERNAME) -replace '[^A-Za-z0-9_.-]', '_'
$name = "pe-diagnostics-$who-$stamp"
$local = $env:LOCALAPPDATA
$user = $env:USERPROFILE
$temp = $env:TEMP
$firmHome = Split-Path (Split-Path (Split-Path $PSScriptRoot))
if ($FixtureRoot) {
  $fixture = (Resolve-Path -LiteralPath $FixtureRoot).Path
  $local = Join-Path $fixture 'local'
  $user = Join-Path $fixture 'user'
  $temp = Join-Path $fixture 'temp'
  $firmHome = Join-Path $fixture 'firm'
  if (!$Destination) { throw 'Supply an explicit destination for a fixture export.' }
}
# A unique short path leaves room for long Codex session paths, including simultaneous exports.
$temp = (New-Item -ItemType Directory -Path $temp -Force).FullName
$stage = (New-Item -ItemType Directory -Path (Join-Path $temp "ped-$stamp")).FullName
$zip = Join-Path $temp "$name.zip"
try {
$log = Join-Path $stage '_export-log.txt'
function Note([string]$text) {
  $line = '[' + (Get-Date).ToString('HH:mm:ss') + '] ' + (Redact $text)
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
  Write-Output $line
}

$product = Join-Path $local 'Positive Energy\Pe.Tools'
$state = Join-Path $product 'state'
Import-DiagnosticSecrets $state $user $firmHome $FixtureRoot
$serviceRoot = Join-Path $state 'service'
$hostUrl = $null
$hostHeaders = @{}
$liveHost = !$FixtureRoot -and [bool](Get-CimInstance Win32_Process -Filter "Name = 'Pe.Host.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($product + '\', [StringComparison]::OrdinalIgnoreCase) } |
  Select-Object -First 1)
$serviceFile = Join-Path $serviceRoot 'host.json'
if (Test-Path -LiteralPath $serviceFile) {
  $service = try { Get-Content -LiteralPath $serviceFile -Raw | ConvertFrom-Json } catch { $null }
  $port = 0
  if ([int]::TryParse([string]$service.port, [ref]$port) -and $port -ge 1 -and $port -le 65535 -and
      $service.lane -eq 'installed' -and $service.pid -gt 0) {
    $process = Get-Process -Id $service.pid -ErrorAction SilentlyContinue
    $recordStart = [datetime]::MinValue
    if ($process -and [datetime]::TryParse([string]$service.processStartUtc, [ref]$recordStart) -and
        [Math]::Abs(($process.StartTime.ToUniversalTime() - $recordStart.ToUniversalTime()).TotalSeconds) -lt 2) {
      $liveHost = $true
      $hostUrl = "http://127.0.0.1:$port"
      $hostHeaders['X-Pe-Service-Token'] = $service.token
    }
  }
}

function Copy-PrivateStream([IO.Stream]$inputStream, [IO.Stream]$outputStream, [int]$depth = 0) {
  if ($depth -gt 4) { throw 'Diagnostic attachment nesting exceeds the collection limit.' }
  $buffer = [IO.MemoryStream]::new()
  try {
    $chunk = New-Object byte[] 65536
    while (($read = $inputStream.Read($chunk, 0, $chunk.Length)) -gt 0) {
      if ($buffer.Length + $read -gt $MaxBinaryBytes) { throw 'Expanded attachment exceeds the collection limit.' }
      $buffer.Write($chunk, 0, $read)
    }
    $bytes = $buffer.GetBuffer()
    if ($buffer.Length -ge 4 -and $bytes[0] -eq 80 -and $bytes[1] -eq 75 -and $bytes[2] -in 3,5,7) {
      Add-Type -AssemblyName System.IO.Compression
      $buffer.Position = 0
      $sourceZip = [IO.Compression.ZipArchive]::new($buffer, [IO.Compression.ZipArchiveMode]::Read, $true)
      try {
        $safeZip = [IO.Compression.ZipArchive]::new($outputStream, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
          $expanded = 0L
          foreach ($entry in $sourceZip.Entries) {
            $expanded += $entry.Length
            if ($expanded -gt $MaxBinaryBytes) { throw 'Expanded attachment exceeds the collection limit.' }
            if (Test-CredentialPath $entry.FullName) { continue }
            if (Test-Known $entry.FullName) { throw 'A diagnostic attachment name contains credential material.' }
            $member = $entry.Open()
            try {
              $safe = $safeZip.CreateEntry($entry.FullName).Open()
              try { Copy-PrivateStream $member $safe ($depth + 1) } finally { $safe.Dispose() }
            } finally { $member.Dispose() }
          }
        } finally { $safeZip.Dispose() }
      } finally { $sourceZip.Dispose() }
      return
    }
    $encoding = Get-TextEncoding $bytes ([int][Math]::Min(4096, $buffer.Length))
    if ($encoding) {
      $masked = Redact ($encoding.GetString($bytes, 0, [int]$buffer.Length).TrimStart([char]0xFEFF))
      $repaired = Repair-Unknown $masked
      $safeBytes = [Text.Encoding]::UTF8.GetBytes($repaired)
    } else {
      [PeDiagnostics.ExactSecrets]::MaskBytes($bytes, [int]$buffer.Length, [string[]]@($knownValues))
      $masked = $byteText.GetString($bytes, 0, [int]$buffer.Length)
      $repaired = Repair-Unknown $masked $true
      $safeBytes = $byteText.GetBytes($repaired)
    }
    if ($repaired -cne $masked) { Note 'Privacy check repaired a pattern miss in an attachment.' }
    $outputStream.Write($safeBytes, 0, $safeBytes.Length)
  } finally { $buffer.Dispose() }
}

function Copy-One([string]$source, [string]$target, [switch]$FullText, [switch]$HideValues) {
  if ((Test-CredentialPath $source) -or (Test-CredentialPath $target)) { return }
  try { $item = Get-Item -LiteralPath $source -Force -ErrorAction Stop }
  catch [Management.Automation.ItemNotFoundException] { return }
  if (Test-Known $target) { throw 'A diagnostic file path contains credential material.' }
  if ($item.Name -match '\.(?:sqlite3?|db)-(?:wal|shm|journal)$') { return }
  if ($item.Name -match '\.(?:sqlite3?|db)$') {
    Note (Export-OfflineSqlite $item.FullName ($target + '.jsonl') $liveHost)
    return
  }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Note 'Skipped a reparse point.'; return }
  $fs = [IO.File]::Open($item.FullName, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $sample = New-Object byte[] 4096
    $sampleSize = Read-Chunk $fs $sample 0 $sample.Length
    $encoding = Get-TextEncoding $sample $sampleSize
    $length = $fs.Length
    $fs.Position = 0
    if (!$encoding) {
      if ($FullText) { throw 'A full installer log could not be decoded as text.' }
      if ($length -gt $MaxBinaryBytes) { Note ("Skipped {0:N0}-byte attachment over the limit: {1}" -f $length, $source); return }
    }
    New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
    if ($encoding) {
      $max = if ($FullText) { $MaxFullTextBytes } else { $MaxFileBytes }
      $tail = $length -gt $max
      if ($tail) {
        $fs.Position = $length - $max
        if ($encoding.CodePage -in 1200,1201) { $fs.Position += $fs.Position % 2 }
        $target += '.tail'
      }
      $bytes = New-Object byte[] ([int][Math]::Min($max, $length - $fs.Position))
      $count = Read-Chunk $fs $bytes 0 $bytes.Length
      $text = $encoding.GetString($bytes, 0, $count).TrimStart([char]0xFEFF)
      if ($tail) {
        $newline = $text.IndexOf([char]10)
        $text = if ($newline -ge 0) { $text.Substring($newline + 1) } else { '' }
        Note ("Kept the newest text (up to {0:N0} bytes of {1:N0}): {2}" -f $max, $length, $source)
      }
      if ($HideValues) {
        $text = [regex]::Replace($text, '("value"\s*:\s*")(?:\\.|[^"\\])*(")', '$1<redacted>$2')
      }
      [IO.File]::WriteAllText($target, (Redact $text))
    } else {
      $out = [IO.File]::Create($target)
      try { Copy-PrivateStream $fs $out } finally { $out.Dispose() }
    }
  } finally { $fs.Dispose() }
}
function Copy-Tree([string]$source, [string]$target, [switch]$Recent, [string]$Filter = '*', [string]$Skip = '', [switch]$FullText) {
  if (Test-CredentialPath $source) { return }; if (-not (Test-Path -LiteralPath $source)) { Note "absent: $source"; return }
  $root = (Get-Item -LiteralPath $source -Force).FullName.TrimEnd('\')
  Get-ChildItem -LiteralPath $root -Recurse -File -Force -Filter $Filter |
    Where-Object { (-not $Recent -or $_.LastWriteTime -ge $since) -and (-not $Skip -or $_.FullName.Substring($root.Length) -notmatch $Skip) } |
    ForEach-Object { Copy-One $_.FullName (Join-Path $target $_.FullName.Substring($root.Length).TrimStart('\')) -FullText:$FullText }
}

function Save-Text([string]$relative, [scriptblock]$produce) {
  $target = Join-Path $stage $relative
  New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
  try { $text = (& $produce | Out-String -Width 400) } catch { $text = "FAILED: $($_.Exception.Message)" }
  [IO.File]::WriteAllText($target, (Redact $text))
}

function Save-Http([string]$route, [string]$file, [int]$timeout = 20) {
  Save-Text "host-http\$file" {
    if (!$hostUrl) { "No installed host service was observed."; return }
    try {
      $body = (Invoke-WebRequest -UseBasicParsing -Uri ($hostUrl + $route) -Headers $hostHeaders -TimeoutSec $timeout).Content
      if ($body -is [byte[]]) { [Text.Encoding]::UTF8.GetString($body) } else { $body }
    }
    catch { "REQUEST FAILED $route :: $($_.Exception.Message)" }
  }
}

function Listing([string]$path, [string]$file) {
  Save-Text "listings\$file" {
    if (Test-Path -LiteralPath $path) {
      Get-ChildItem -LiteralPath $path -Recurse -Force | Where-Object { !(Test-CredentialPath $_.FullName) } |
        Select-Object @{n='LastWrite';e={$_.LastWriteTime.ToString('s')}}, @{n='Bytes';e={if ($_.PSIsContainer) {''} else {$_.Length}}}, FullName |
        Format-Table -AutoSize
    } else { "absent: $path" }
  }
}

Note "Pe.Tools diagnostics export for $who, last $Days days, staging $stage"

# --- 1. The running host (read-only routes) ----------------------------------------------------
Save-Http '/host/status' 'host-status.json'
Save-Http '/host/update' 'host-update-plan.json'
Save-Http '/pe/homes' 'homes.json'
Save-Http '/pe/features' 'features.json'
Save-Http '/pe/plugins' 'plugins.json'
Save-Http '/pe/environment' 'environment.json'

# --- 2. Product install, state, logs -----------------------------------------------------------
Copy-One (Join-Path $product 'product.payloads.json') (Join-Path $stage 'product\product.payloads.json')
Get-ChildItem -LiteralPath (Join-Path $product 'bin') -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'product.payloads.json') } | ForEach-Object {
  Copy-One (Join-Path $_.FullName 'product.payloads.json') (Join-Path $stage "product\bin-$($_.Name)-product.payloads.json")
}
Listing (Join-Path $product 'bin') 'bin.txt'
Listing (Join-Path $product 'shims') 'shims.txt'
Copy-Tree (Join-Path $product 'logs') (Join-Path $stage 'product\logs')
Get-ChildItem -LiteralPath $product -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'product.payloads.json' } |
  ForEach-Object { Copy-One $_.FullName (Join-Path $stage "product\root\$($_.Name)") }

# Pea transcripts: one folder per harness thread (meta.json + events.jsonl), and every file the person
# attached to a chat (attachments\<turn>\..., threads.ts promptBlocks), copied whole up to MaxBinaryBytes.
Copy-Tree (Join-Path $state 'harness-threads') (Join-Path $stage 'state\harness-threads')
Listing (Join-Path $state 'harness-threads') 'harness-threads.txt'
# Update, install and service records (the hung-update evidence lives here).
foreach ($f in 'host-update.json','install.json','homes.json','plugins.json','shipped-pods.json','places.json','stored-notices.jsonl','inference-endpoint.json','agent-inference.json','msi-bootstrap.log') {
  Copy-One (Join-Path $state $f) (Join-Path $stage "state\$f")
}
foreach ($d in 'install','service','msi-bootstrap','Agent','Global','host','ducts','Runs','route-state','reports','captures','browser','shipped-pod-originals') {
  Copy-Tree (Join-Path $state $d) (Join-Path $stage "state\$d") -Recent
}
# Codex / Claude homes Pea owns: config, session transcripts and logs (auth.json is excluded by name).
# Their plugin/skill/temp caches are vendor content (and exceed MAX_PATH), not evidence.
$harnessCaches = '\\(\.tmp|tmp|plugins|skills|\.sandbox|\.sandbox_migration|packages|node_modules|cache)(\\|$)'
Copy-Tree (Join-Path $state 'codex-endpoints') (Join-Path $stage 'state\codex-endpoints') -Skip $harnessCaches
Get-ChildItem -LiteralPath $state -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'claude|codex' -and $_.Name -ne 'codex-endpoints' } |
  ForEach-Object { Copy-Tree $_.FullName (Join-Path $stage "state\$($_.Name)") -Recent -Skip $harnessCaches }
# The T3 engine (0.7.34 and later): its logs, engine settings and chat store, plus the engine homes
# Pea writes. The secrets folder is never copied; auth.json and .credentials.json are excluded by name.
$t3 = Join-Path $state 't3\userdata'
Copy-Tree (Join-Path $t3 'logs') (Join-Path $stage 'state\t3\logs') -Recent
foreach ($f in 'settings.json','server-runtime.json','model-manifest.json') {
  Copy-One (Join-Path $t3 $f) (Join-Path $stage "state\t3\$f") -HideValues:($f -eq 'settings.json')
}
$db = Join-Path $t3 'statev2.sqlite'
$sqliteStatus = Export-OfflineSqlite $db (Join-Path $stage 'state\t3\statev2.sqlite.jsonl') $liveHost
Copy-Tree (Join-Path $state 't3-provider-homes') (Join-Path $stage 'state\t3-provider-homes') -Recent -Skip $harnessCaches
Listing (Join-Path $state 't3') 't3.txt'
Listing (Join-Path $state 't3-provider-homes') 't3-provider-homes.txt'
# The firm's gateway file, when this script runs from the firm home's Pods folder.
$firmGateway = Join-Path $firmHome 'Settings\agent-inference.json'
if (Test-Path -LiteralPath $firmGateway) { Copy-One $firmGateway (Join-Path $stage 'firm\agent-inference.json') }
# What the gateway tells THIS machine: proves the address is reachable from here and what it offers.
$gateways = @((Join-Path $state 'agent-inference.json'), $firmGateway) | Where-Object { Test-Path -LiteralPath $_ } |
  ForEach-Object { try { (Get-Content -LiteralPath $_ -Raw | ConvertFrom-Json).gateway } catch { } } |
  Where-Object { $_ -match '^https?://' } | Select-Object -Unique
foreach ($g in $gateways | Where-Object { !$FixtureRoot }) {
  Save-Text ("gateway\" + (([uri]$g).Host) + '-models.json') {
    try { (Invoke-WebRequest -UseBasicParsing -Uri ($g.TrimEnd('/') + '/v1/models') -TimeoutSec 15).Content }
    catch { "REQUEST FAILED $g/v1/models :: $($_.Exception.Message)" }
  }
}
# One line per engine saying which road and credential Pea last applied. Presence only, never a value.
$codexLane = (Select-String -LiteralPath (Join-Path $state 't3-provider-homes\codex\config.toml') -Pattern '^(model_provider|base_url|env_key|requires_openai_auth)\s*=' -ErrorAction SilentlyContinue | ForEach-Object { $_.Line }) -join '; '
$claudeLane = (Select-String -LiteralPath (Join-Path $state 't3-provider-homes\claude\pea-settings.json') -Pattern 'ANTHROPIC_(BASE_URL|API_KEY|AUTH_TOKEN)' -ErrorAction SilentlyContinue | ForEach-Object { ($_.Line.Trim() -replace '(?i)("ANTHROPIC_(API_KEY|AUTH_TOKEN)"\s*:\s*")[^"]+', '$1<set>') }) -join ' '
if (-not $claudeLane) { $claudeLane = 'direct to Anthropic; no route or key line in pea-settings.json, so the key (if any) comes from the engine process environment' }
$present = { param($p) if (Test-Path -LiteralPath $p) { 'present' } else { 'absent' } }
$instances = try {
  ((Get-Content -LiteralPath (Join-Path $state 't3\userdata\settings.json') -Raw -ErrorAction Stop | ConvertFrom-Json).providerInstances.PSObject.Properties |
    ForEach-Object { '{0} ({1}, {2})' -f $_.Name, $_.Value.driver, $(if ($_.Value.enabled) { 'on' } else { 'off' }) }) -join ', '
} catch { '(settings.json unreadable)' }
$found = foreach ($exe in 'codex', 'claude', 'git', 'gh', 'node') {
  $hit = @(& where.exe $exe 2>$null)
  '{0}: {1}' -f $exe, $(if ($hit.Count) { $hit -join ' | ' } else { 'NOT FOUND on this PATH' })
}
$lanes = @(
  "- Codex: $codexLane",
  "- Claude: $claudeLane",
  ('- Gateway override: ' + $(try { $g0 = (Get-Content -LiteralPath (Join-Path $state 'agent-inference.json') -Raw -ErrorAction Stop | ConvertFrom-Json).gateway; if ($g0) { $g0 } else { '(empty: follows the firm file)' } } catch { '(no file)' })),
  ('- Firm gateway file: ' + $(try { (Get-Content -LiteralPath $firmGateway -Raw -ErrorAction Stop | ConvertFrom-Json).gateway } catch { '(none)' })),
  "- Engine instances: $instances",
  ('- Codex sign-in file: ' + (& $present (Join-Path $state 't3-provider-homes\codex\auth.json')) + '; Claude sign-in file: ' + (& $present (Join-Path $state 't3-provider-homes\claude\.credentials.json')) + '; firm keys file: ' + (& $present (Join-Path $firmHome 'keys.json'))),
  '- Programs on the PATH this export ran with (the engine may see a different PATH):'
) + @($found | ForEach-Object { "  - $_" })
Save-Text 'machine\programs.txt' { $found }
Listing $state 'state.txt'
Listing (Join-Path $state 'pea-work') 'pea-work.txt'

# Read both the on-disk step journal and the independent timing record.
$updateReceipts = Join-Path $local 'Pe.Revit.Sdk\sessions\receipts\_update'
Copy-Tree $updateReceipts (Join-Path $stage 'update-receipts\dir') -Recent -Skip '\.msi\.log$'
Copy-Tree $updateReceipts (Join-Path $stage 'installer\update') -Recent -Filter '*.msi.log' -FullText

# The user's own harness configs (MCP servers matter for Codex), redacted.
Copy-One (Join-Path $user '.codex\config.toml') (Join-Path $stage 'user\codex-config.toml')
Copy-One (Join-Path $user '.claude\settings.json') (Join-Path $stage 'user\claude-settings.json')
Copy-One (Join-Path $user '.claude.json') (Join-Path $stage 'user\claude.json')

if (!$FixtureRoot) {
# --- 3. Installer evidence ---------------------------------------------------------------------
Get-ChildItem -LiteralPath $temp -File -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -ge $since -and ($_.Name -match '^MSI.*\.LOG$' -or $_.Name -match '(?i)pe[-.]?tools|pe-revit|pe\.host|wix|vc_redist|dd_') } |
  ForEach-Object { Copy-One $_.FullName (Join-Path $stage "installer\temp\$($_.Name)") }
Get-ChildItem -LiteralPath $temp -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -ge $since -and $_.Name -match '(?i)pe[-.]?tools|pe-revit|pe\.update' } |
  ForEach-Object { Copy-Tree $_.FullName (Join-Path $stage "installer\temp-dirs\$($_.Name)") }
Save-Text 'installer\uninstall-entries.txt' {
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' |
    ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } |
    Where-Object { $_.DisplayName -match '(?i)pe\.tools|positive energy|visual c\+\+|\.net|revit|google drive' } |
    Select-Object DisplayName, DisplayVersion, Publisher, InstallDate, InstallLocation | Sort-Object DisplayName | Format-Table -AutoSize
}
Save-Text 'installer\pending-reboot.txt' {
  'RebootPending: ' + (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
  'InProgress (Windows Installer): ' + (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\InProgress')
  'PendingFileRenameOperations: ' + [bool](Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue)
}

# --- 4. Revit ----------------------------------------------------------------------------------
Get-ChildItem -LiteralPath (Join-Path $local 'Autodesk\Revit') -Directory -Filter 'Autodesk Revit 20*' -ErrorAction SilentlyContinue | ForEach-Object {
  $year = $_.Name -replace '\D', ''
  Get-ChildItem -LiteralPath (Join-Path $_.FullName 'Journals') -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -ge $since } |
    ForEach-Object { Copy-One $_.FullName (Join-Path $stage "revit\journals-$year\$($_.Name)") }
}
Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Autodesk\Revit\Addins') -Directory -ErrorAction SilentlyContinue | ForEach-Object {
  Copy-Tree $_.FullName (Join-Path $stage "revit\addins-$($_.Name)") -Filter '*.addin'
}
Get-ChildItem -LiteralPath (Join-Path $env:ProgramData 'Autodesk\Revit\Addins') -Directory -ErrorAction SilentlyContinue | ForEach-Object {
  Copy-Tree $_.FullName (Join-Path $stage "revit\programdata-addins-$($_.Name)") -Filter '*.addin'
}

# --- 5. Machine ---------------------------------------------------------------------------------
Save-Text 'machine\os.txt' {
  Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber, OSArchitecture, LastBootUpTime, FreePhysicalMemory, TotalVisibleMemorySize | Format-List
  Get-CimInstance Win32_ComputerSystem | Select-Object Manufacturer, Model, TotalPhysicalMemory | Format-List
  'PowerShell ' + $PSVersionTable.PSVersion
  'Culture ' + (Get-Culture).Name + ' / UI ' + (Get-UICulture).Name
}
Save-Text 'machine\drives.txt' {
  Get-PSDrive -PSProvider FileSystem | Select-Object Name, Root, Used, Free, DisplayRoot | Format-Table -AutoSize
  Get-ChildItem 'G:\Shared drives' -Directory -ErrorAction SilentlyContinue | Select-Object Name
  Get-Process GoogleDriveFS -ErrorAction SilentlyContinue | Select-Object Id, Path, StartTime
}
Save-Text 'machine\processes.txt' {
  Get-CimInstance Win32_Process |
    Where-Object { $_.Name -match '(?i)^(pe\.|pea|t3|revit|msiexec|pe-revit|codex|claude|node|dotnet|powershell|pwsh|cmd|conhost|googledrive)' } |
    Select-Object ProcessId, ParentProcessId, Name, CreationDate, ExecutablePath,
      @{ Name = 'CommandLine'; Expression = { Redact $_.CommandLine } } | Format-List
}
Save-Text 'machine\dotnet.txt' { & dotnet --list-runtimes 2>&1; & dotnet --list-sdks 2>&1 }
Save-Text 'machine\environment.txt' {
  Get-ChildItem Env: | Where-Object { $_.Name -match '(?i)^(PE_|PATH$|CODEX|CLAUDE|ANTHROPIC_BASE|OPENAI_BASE|NODE|DOTNET|PROCESSOR_ARCH)' } |
    ForEach-Object { if ($_.Name -match '(?i)key|token|secret') { "$($_.Name)=<set>" } else { "$($_.Name)=$($_.Value)" } }
}
Save-Text 'machine\network.txt' {
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -ge 5100 -and $_.LocalPort -le 5300 } |
    Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize
  foreach ($u in 'https://api.github.com','https://api.openai.com','https://api.anthropic.com','https://api.cloud.llamaindex.ai') {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri $u -Method Head -TimeoutSec 10; "$u -> $($r.StatusCode)" } catch { "$u -> $($_.Exception.Message)" }
  }
}
Save-Text 'machine\eventlog-application.txt' {
  Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $since } -ErrorAction SilentlyContinue |
    Where-Object { $_.ProviderName -match '(?i)MsiInstaller|Application Error|\.NET Runtime|Windows Error Reporting|Application Hang|SideBySide' -or $_.Message -match '(?i)Pe\.Host|pea\.exe|Pe\.Tools|Revit|pe-revit' } |
    Select-Object -First 400 TimeCreated, ProviderName, Id, LevelDisplayName, Message | Format-List
}
Listing (Join-Path $local 'CrashDumps') 'crashdumps.txt'

}
# --- 6. Package and publish ---------------------------------------------------------------------
foreach ($file in Get-ChildItem -LiteralPath $stage -Recurse -File) {
  $stream = [IO.File]::OpenRead($file.FullName)
  try {
    $sample = New-Object byte[] 4096
    $encoding = Get-TextEncoding $sample (Read-Chunk $stream $sample 0 $sample.Length)
  } finally { $stream.Dispose() }
  if (!$encoding -or $file.Length -gt $MaxFullTextBytes) { continue }
  $original = $encoding.GetString([IO.File]::ReadAllBytes($file.FullName)).TrimStart([char]0xFEFF)
  $repaired = Repair-Unknown $original
  if ($repaired -cne $original) {
    [IO.File]::WriteAllText($file.FullName, $repaired)
    if ($file.FullName -ne $log) { Note 'Privacy check repaired a pattern miss in staged text.' }
  }
}
Note ("collected in {0:N0}s" -f ((Get-Date) - $started).TotalSeconds)
$summary = @(
  "# Pe.Tools diagnostics: $who", '',
  "- Exported: $($started.ToString('s')) local, last $Days days",
  "- Host status: see host-http/host-status.json; update plan: host-http/host-update-plan.json",
  "- Pea transcripts: state/t3/statev2.sqlite.jsonl when the database can be read offline, or state/harness-threads/<thread>/events.jsonl",
  "- SQLite: $sqliteStatus",
  "- Engine: state/t3/logs, state/t3/settings.json (values blanked), state/t3-provider-homes, gateway/<host>-models.json",
  '', '## Setups last applied', '', ($lanes -join "`r`n"), '',
  "- Logs: product/logs (host.log.txt may be a tail), Revit journals under revit/",
  "- Update timings: update-receipts/dir, as request-bound .timings.json files next to the step journals. Verbose Windows Installer logs are in installer/update, capped at 64 MiB by default.",
  "- Known credential values are masked and checked before publication. Detection of unknown secrets is best-effort.",
  '', '## Export log', '', (Get-Content -LiteralPath $log -Raw)
) -join "`r`n"
[IO.File]::WriteAllText((Join-Path $stage 'SUMMARY.md'), (Repair-Unknown (Redact $summary)))

Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, 'Optimal', $false)
Assert-CleanArchive $zip
$zipBytes = (Get-Item -LiteralPath $zip).Length

if (-not $Destination) {
  try { $firm = if ($hostUrl) { ((Invoke-WebRequest -UseBasicParsing -Uri ($hostUrl + '/pe/homes') -Headers $hostHeaders -TimeoutSec 20).Content | ConvertFrom-Json).homes | Where-Object { $_.tier -eq 'firm' } | Select-Object -First 1 -ExpandProperty path } } catch { $firm = $null }
  if (-not $firm) {
    $firm = Get-PSDrive -PSProvider FileSystem | ForEach-Object { Get-ChildItem (Join-Path $_.Root 'Shared drives') -Directory -ErrorAction SilentlyContinue } |
      ForEach-Object { Join-Path $_.FullName '04 PE Software Files\Pe.Tools' } | Where-Object { Test-Path (Join-Path $_ 'pe-home.json') } | Select-Object -First 1
  }
  if ($firm) { $Destination = Join-Path $firm 'Diagnostics' } else { $Destination = Join-Path $user 'Desktop'; Note 'no firm home found; writing to the Desktop' }
}
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
Copy-Item -LiteralPath $zip -Destination (Join-Path $Destination "$name.zip") -Force
Copy-Item -LiteralPath (Join-Path $stage 'SUMMARY.md') -Destination (Join-Path $Destination "$name.SUMMARY.md") -Force
Write-Output (Redact ("DONE: {0} ({1:N1} MB) -> {2}" -f "$name.zip", ($zipBytes / 1MB), $Destination))
} finally {
  # A refused archive may contain unredacted material in staging. Remove only this export's paths.
  if ([IO.Path]::GetDirectoryName($stage) -eq $temp -and [IO.Path]::GetFileName($stage) -eq "ped-$stamp") {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
}
