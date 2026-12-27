<#
.SYNOPSIS
  Write a Pe.Tools support ZIP and summary without starting the host or Revit.
.DESCRIPTION
  Windows PowerShell 5.1. Copy just this file to Pods/pe-diagnostics/tools.
  powershell -NoProfile -ExecutionPolicy Bypass -File Export-PeDiagnostics.ps1
  -Destination defaults to the firm's Diagnostics folder in the Pod, otherwise Desktop.
  Review before sharing. Simple token masking can miss private data in logs.
  -FixtureRoot reads <root>/local and <root>/roaming, and skips the Windows event logs.
#>
[CmdletBinding()]
param(
  [string]$Destination,
  [ValidateRange(0, 365000)][int]$Days = 7,
  [ValidateRange(1024, 67108864)][int]$MaxFileBytes = 40MB,
  [ValidateNotNullOrEmpty()][string]$FixtureRoot
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$local = $env:LOCALAPPDATA
$roaming = $env:APPDATA
if ($FixtureRoot) {
  if (!$Destination) { throw 'Supply an explicit destination for a fixture export.' }
  $fixture = (Resolve-Path -LiteralPath $FixtureRoot).Path
  $local = Join-Path $fixture 'local'
  $roaming = Join-Path $fixture 'roaming'
}
if (!$Destination) {
  if ($PSScriptRoot -match '[\\/]Pods[\\/]pe-diagnostics[\\/]tools$') {
    $Destination = Join-Path $PSScriptRoot '../../../Diagnostics'
  } else {
    $Destination = [Environment]::GetFolderPath('DesktopDirectory')
  }
}
$Destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
$since = [DateTime]::UtcNow.AddDays(-$Days)
$product = 'Positive Energy/Pe.Tools'
$notes = [Collections.Generic.List[string]]::new()
$entries = [Collections.Generic.List[string]]::new()

# Resolve only fixed directories below a profile root. Never follow junctions or file links.
function Get-Source([string]$relative, [string]$base = $local) {
  $path = $base
  try {
    $item = $null
    foreach ($part in $relative.Split('/')) {
      $path = Join-Path $path $part
      if (!(Test-Path -LiteralPath $path)) { return }
      $item = Get-Item -LiteralPath $path -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $notes.Add("Skipped linked folder or file $relative"); return }
    }
    $item
  } catch { $notes.Add("Skipped unreadable $relative") }
}

function Find-Files([string]$root, [string]$pattern, [int]$depth) {
  try { $children = @(Get-ChildItem -LiteralPath $root -Force) } catch { $notes.Add("Skipped unreadable folder $(Split-Path $root -Leaf)"); return }
  foreach ($child in $children) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { $notes.Add("Skipped link $($child.Name)") }
    elseif ($child.PSIsContainer) { if ($depth -gt 0) { Find-Files $child.FullName $pattern ($depth - 1) } }
    elseif ($child.Name -match $pattern) { $child }
  }
}

function Get-Folders([string]$relative, [string]$skip, [int]$newest) {
  $source = Get-Source $relative
  if (!$source -or !$source.PSIsContainer) { return }
  try {
    Get-ChildItem -LiteralPath $source.FullName -Force -Directory | Where-Object Name -notmatch $skip |
      Sort-Object LastWriteTimeUtc -Descending | Select-Object -First $newest
  } catch { $notes.Add("Skipped unreadable folder $relative") }
}

# Secrets are read only to mask them; no file they come from is copied as such.
# The host claim, lock files and bridge endpoints can each hold a token, even when damaged.
$secrets = [Collections.Generic.HashSet[string]]::new()
$serviceToken = $false
foreach ($place in "$product/state/service", 'Pe.Revit.Sdk/sessions') {
  $folder = Get-Source $place
  if (!$folder) { continue }
  foreach ($file in Find-Files $folder.FullName '\.(json|lock)(\.[\w-]+)*$' 0) {
    try {
      $stream = [IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite, Delete')
      try { $claim = [IO.StreamReader]::new($stream).ReadToEnd() } finally { $stream.Dispose() }
    } catch { continue }
    foreach ($match in [regex]::Matches($claim.Replace("`0", ''), '(?i)"(?:serviceToken|token)"\s*:\s*"([^"\\]{8,})"')) {
      $null = $secrets.Add($match.Groups[1].Value)
      if ($file.Name -eq 'host.json') { $serviceToken = $true }
    }
  }
}
if (!$serviceToken) { $notes.Add('No readable service token in host.json: every bare ID in product and service logs is masked.') }

function Protect-Text([string]$text, [string]$name) {
  foreach ($secret in $secrets) { $text = $text.Replace($secret, '<redacted>') }
  $text = $text -replace '\b(?:Bearer[ \t]+|sk-|ghp_|phc_)[A-Za-z0-9._~+/=-]+', '<redacted>'
  $text = $text -replace '\beyJ[\w-]+\.[\w-]+\.[\w-]*', '<redacted>'
  $text = $text -replace '(?i)((?<!publickey)(?:token|secret|password|authorization|cookie|api[_-]?key|code_verifier)["'']?[ \t]*[:=][ \t]*["'']?)[^\s"'',;&<>{}\[\]]{8,}', '$1<redacted>'
  $text = $text -replace '(?i)([?&#](?:code|sig|key)=)[^&\s"''<>]+', '$1<redacted>'
  if ($name -like 'sdk/*') { $text = $text -replace '(?i)(?<![^\\/"''\r\n:])[^\\/"''\r\n:]+\.(rvt|rfa|rte|rft)\b', '<model>.$1' }
  if (!$serviceToken -and $name -match '^(product|state)/') {
    $text = $text -replace '(?i)(?<![\w{-])([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w}-])', '<redacted>'
  }
  $text
}

function Add-Text([string]$name, [string]$text) {
  $writer = [IO.StreamWriter]::new($archive.CreateEntry($name).Open())
  try { $writer.Write($text) } finally { $writer.Dispose() }
  $entries.Add($name)
}

# Only Revit's numeric fields and literal markers can cross into a default export.
# Open timings include nested links. Missing exit markers can also mean a running session.
function Get-JournalSummary($item, [string]$text, [long]$size, [bool]$sampled) {
  $clock = [regex]"(?m)^[ \t]*'C ([0-9]{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3});"
  $times = $clock.Matches($text)
  $opens = [regex]::Matches($text, "(?m)^[ \t]*'[ \t]*([0-9]{1,7}\.[0-9]{1,6})[! \t]+[0-9]+:<+FormOrAbandon::openFromModelPath\b")
  $seconds = for ($i = [Math]::Max(0, $opens.Count - 20); $i -lt $opens.Count; $i++) {
    [double]::Parse($opens[$i].Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
  }
  $startup = [regex]::Matches($text, '\bAPI_(SUCCESS|ERROR) \{ Starting External Application: (Pe\.(?:App|Revit\.Bridge|Revit\.Sdk\.Bootstrap)),')
  $frames = [regex]::Matches($text, '\bat (Pe\.App|Pe\.Revit\.Sdk\.Bootstrap|Pe\.Revit\.Bridge|Pe\.Revit|Pe\.Shared|Autodesk\.Revit|System)\.')
  $exceptions = [regex]::Matches($text, '\b(?:ArgumentNull|Argument|InvalidOperation|NullReference|FileNotFound|FileLoad|MissingMethod|TypeLoad|BadImageFormat|OutOfMemory|AccessViolation|SEH|External|Internal|CorruptModel|UnauthorizedAccess|IO)Exception\b')
  [ordered]@{
    lastWriteUtc = $item.LastWriteTimeUtc.ToString('o')
    sourceBytes = $size
    headTailOnly = $sampled
    release = [regex]::Match($text, "(?m)^' Release: ([0-9]{4}(?:\.[0-9]{1,5}){0,4})\b").Groups[1].Value
    firstMarkerLocal = [string]$(if ($times.Count) { $times[0].Groups[1].Value })
    lastMarkerLocal = [string]$(if ($times.Count) { $times[$times.Count - 1].Groups[1].Value })
    modelOpenTimings = $opens.Count
    last20ModelOpenSeconds = @($seconds)
    journalExitMarker = $text -match ';\s+Journal Exit\b'
    unhandledMarker = $text -match '\bunhandledExceptionFilter is executed|\bunhandled exception\b|\bfatal error\b'
    lastExceptionCodes = @([regex]::Matches($text, '\bExceptionCode=(0x[a-fA-F0-9]{1,8})\b') |
      Select-Object -Last 10 | ForEach-Object { $_.Groups[1].Value })
    exceptionTypes = @($exceptions | ForEach-Object { $_.Value } | Sort-Object -Unique)
    stackNamespaces = @($frames | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
    peStartup = @($startup | ForEach-Object { $_.Groups[2].Value + ' ' + $_.Groups[1].Value } | Sort-Object -Unique)
    peAssemblyConflictMarker = $text -match 'Assembly version conflict in some references in Pe\.'
    schemaConflictMarker = $text -match '\bschema conflict\b|\bconflict(?:ing)? schema\b|\bschema\b[^\r\n]{0,150}\bconflicts? with\b'
  } | ConvertTo-Json
}

function Export-Files([string]$directory, [string]$folder, [string]$pattern, [int]$Depth = 0, [int]$Newest = 100,
  [string]$Match, [switch]$Always, [switch]$Journals) {
  $source = Get-Source $directory
  if (!$source -or !$source.PSIsContainer) { return }
  $files = Find-Files $source.FullName $pattern $Depth |
    Where-Object { $Always -or $_.LastWriteTimeUtc -ge $since } |
    Sort-Object LastWriteTimeUtc -Descending | Select-Object -First $Newest
  foreach ($file in $files) {
    $name = "$folder/$($file.FullName.Substring($source.FullName.Length + 1).Replace('\', '/'))"
    try {
      $stream = [IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite, Delete')
      try {
        $size = $stream.Length
        $reader = [IO.StreamReader]::new($stream)
        $null = $reader.Peek() # Detect UTF-8/UTF-16 BOM before seeking.
        $sampled = $Journals -and $size -gt 24MB
        if ($sampled) {
          $bytes = [IO.BinaryReader]::new($stream)
          $stream.Position = 0
          $head = $reader.CurrentEncoding.GetString($bytes.ReadBytes(12MB)).TrimStart([char]0xFEFF)
          $stream.Position = $size - 12MB
          $text = $head + "`n" + $reader.CurrentEncoding.GetString($bytes.ReadBytes(12MB))
        } elseif (!$Journals -and $size -gt $MaxFileBytes) {
          $reader.DiscardBufferedData()
          $newlineBytes = $reader.CurrentEncoding.GetByteCount("`n")
          $stream.Position = $size - $MaxFileBytes - $newlineBytes + ($MaxFileBytes % $newlineBytes)
          $null = $reader.ReadLine() # Never emit a partial first line after the cut.
          $text = $reader.ReadToEnd()
          $name += '.tail'
        } else {
          $text = $reader.ReadToEnd()
        }
      } finally { $stream.Dispose() }
      # NULs from a crash or an unmarked UTF-16 file would hide a secret from the masks.
      $text = $text.Replace("`0", '')
      if ($Match -and $text -notmatch $Match) { continue }
      if ($Journals) {
        Add-Text "$folder/$($file.BaseName).summary.json" (Get-JournalSummary $file $text $size $sampled)
      } else {
        Add-Text $name (Protect-Text $text $name)
      }
    } catch { $notes.Add("Skipped unreadable $name") }
  }
}

# Names, sizes and times of every manifest; only our own are opened, for the assembly they load.
function Export-Addins {
  $root = Get-Source 'Autodesk/Revit/Addins' $roaming
  if (!$root) { $notes.Add('No Revit add-in folder'); return }
  $lines = foreach ($file in Find-Files $root.FullName '\.addin$' 1 | Sort-Object FullName) {
    $relative = $file.FullName.Substring($root.FullName.Length + 1).Replace('\', '/')
    "$relative $($file.Length) bytes $($file.LastWriteTimeUtc.ToString('o'))"
    if ($file.Name -notmatch '^(!!)?Pe\.') { continue }
    try {
      foreach ($match in [regex]::Matches([IO.File]::ReadAllText($file.FullName), '<Assembly>\s*([^<]+?)\s*</Assembly>')) {
        $assembly = [Net.WebUtility]::HtmlDecode($match.Groups[1].Value)
        "  assembly $assembly exists=$([IO.File]::Exists([IO.Path]::Combine($file.DirectoryName, $assembly)))"
      }
    } catch { $notes.Add("Skipped unreadable manifest $relative") }
  }
  if (!$lines) { $notes.Add('No Revit add-in manifests'); return }
  Add-Text 'revit/addins.txt' (Protect-Text ($lines -join "`r`n") 'revit/addins.txt')
}

# Installer, host, app and crash records Windows keeps outside the product folder.
function Export-Events {
  $queries = @('MsiInstaller', 'Application Error', 'Application Hang', '.NET Runtime' | ForEach-Object { @{ LogName = 'Application'; ProviderName = $_ } })
  $queries += @{ LogName = 'Microsoft-Windows-CodeIntegrity/Operational'; Id = 3033, 3077 }
  $lines = foreach ($query in $queries) {
    $query.StartTime = $since.ToLocalTime()
    try {
      Get-WinEvent -FilterHashtable $query -MaxEvents 2000 -ErrorAction Stop |
        Where-Object { $_.Message -match 'Pe\.|Positive Energy|Revit\.exe' } | Select-Object -First 100 |
        ForEach-Object { "$($_.TimeCreated.ToUniversalTime().ToString('o')) $($_.ProviderName) $($_.Id) $($_.Message)" }
    } catch {
      if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $notes.Add("Skipped Windows events $($query.LogName) $($query.ProviderName)") }
    }
  }
  if ($lines) { Add-Text 'windows/events.txt' (Protect-Text ($lines -join "`r`n") 'windows/events.txt') }
}

$stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$base = Join-Path $Destination "pe-diagnostics-$stamp"
[IO.Directory]::CreateDirectory($Destination) | Out-Null
$archive = [IO.Compression.ZipFile]::Open("$base.tmp", 'Create')
try {
  try {
    # Anchored names only. No configuration, credentials, screenshots, browser data or raw journals.
    $hostLogs = 'host\.log(?:\.\d+\.txt|(?:\.txt)?(?:\.\d+)?)'
    $startup = 'host\.json\.(?:\d+\.(?:unpack|revit)|[a-f0-9-]{36}\.renderer)\.json|host\.install-start\.json'
    Export-Files "$product/logs" 'product/logs' "^($hostLogs|(revit|tray)\.log\.txt|log\.txt|host-fatal\.jsonl)$"
    Export-Files $product 'product' '^(product\.payloads|tray-(resume|pin|cache-version)-[\w.-]+)\.json$' -Always
    Export-Files "$product/state/service" 'state/service' "^($hostLogs|$startup)$"
    Export-Files "$product/state" 'state' '^msi-bootstrap\.log$' -Always
    Export-Files "$product/state/msi-bootstrap" 'installer/bootstrap' '\.log$' -Always
    Export-Files "$product/state/install" 'state/install' '\.(json|jsonl|log)$' -Depth 1 -Always
    Export-Files 'Temp' 'installer/temp' '^MSI\w*\.log$' -Match 'Pe\.Tools' -Newest 30
    $stalls = 'state/PeaServer/userdata/logs'
    Export-Files "$product/$stalls" $stalls '^event-loop-stalls\.ndjson(?:\.\d+)?$'

    $sdk = 'Pe.Revit.Sdk/sessions'
    Export-Files "$sdk/updates" 'sdk/sessions/updates' '\.progress\.json$|\.msi\.log$'
    Export-Files "$sdk/updates" 'sdk/sessions/updates' '\.plan\.json$' -Newest 50
    Export-Files "$sdk/receipts/_update" 'sdk/sessions/receipts/_update' '\.(json|jsonl|log)$' -Depth 1 -Newest 1000
    foreach ($store in Get-Folders "$sdk/receipts" '^_update$' 30) {
      Export-Files "$sdk/receipts/$($store.Name)" "sdk/sessions/receipts/$($store.Name)" '\.(json|jsonl|log)$'
    }
    Export-Files "$sdk/receipts" 'sdk/sessions/receipts' '\.(json|jsonl|log)$'
    Export-Files $sdk 'sdk/sessions' '^(\d+|seat-\d+)\.json$' -Newest 40
    Export-Files $sdk 'sdk/sessions' '\.events\.jsonl$' -Newest 40
    Export-Files "$sdk/dialog-observations" 'sdk/sessions/dialog-observations' '\.json$' -Newest 40
    $rows = '^(session|launch|failure|stopped|quarantine-[\w-]+)\.json$'
    Export-Files 'Pe.Revit.Sdk/registry' 'sdk/registry' $rows -Depth 1 -Newest 200
    # Rows written before the registry moved out of the sessions folder.
    foreach ($row in Get-Folders $sdk '^(receipts|updates|\.)' 40) {
      Export-Files "$sdk/$($row.Name)" "sdk/sessions/$($row.Name)" $rows -Depth 1
    }
    foreach ($year in 2023..2026) {
      Export-Files "Autodesk/Revit/Autodesk Revit $year/Journals" "revit/$year" '^journal\.\d{4,8}\.txt$' -Newest 3 -Journals
    }
    Export-Addins
    if (!$FixtureRoot) { Export-Events }
    $summary = @("# Pe.Tools diagnostics, last $Days days", 'Review logs for private data before sharing. Token masking is best effort.',
      'Journal timings include links. A missing exit marker alone does not prove a crash.', '', $notes, '', $entries
    ) | ForEach-Object { $_ }
    $summary = $summary -join [Environment]::NewLine
    Add-Text 'SUMMARY.md' $summary
  } finally { $archive.Dispose() }
  [IO.File]::WriteAllText("$base.SUMMARY.md", $summary)
  [IO.File]::Move("$base.tmp", "$base.zip")
} finally {
  if ([IO.File]::Exists("$base.tmp")) { [IO.File]::Delete("$base.tmp") }
}
$zip = Get-Item -LiteralPath "$base.zip"
Write-Output ("DONE: {0} ({1:N1} MB) -> {2}" -f $zip.Name, ($zip.Length / 1MB), $Destination)
