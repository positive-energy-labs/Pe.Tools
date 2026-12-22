<#
.SYNOPSIS
  Write a Pe.Tools support ZIP and summary without starting the host or Revit.
.DESCRIPTION
  Windows PowerShell 5.1. Copy just this file to Pods/pe-diagnostics/tools.
  powershell -NoProfile -ExecutionPolicy Bypass -File Export-PeDiagnostics.ps1
  -Destination defaults to the firm's Diagnostics folder in the Pod, otherwise Desktop.
  Review before sharing. Simple token masking can miss private data in logs.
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
if ($FixtureRoot) {
  if (!$Destination) { throw 'Supply an explicit destination for a fixture export.' }
  $local = Join-Path (Resolve-Path -LiteralPath $FixtureRoot).Path 'local'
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

# Resolve only fixed directories below local app data. Never follow junctions or file links.
function Get-Source([string]$relative) {
  $path = $local
  foreach ($part in $relative.Split('/')) {
    $path = Join-Path $path $part
    if (!(Test-Path -LiteralPath $path)) { return }
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
  }
  $item
}

# The service claim is the sole masking input. Never publish it or inspect provider homes.
$claim = Get-Source "$product/state/service/host.json"
$token = $null
if ($claim) {
  try { $token = ([IO.File]::ReadAllText($claim.FullName) | ConvertFrom-Json).token }
  catch { throw 'Cannot read the active service claim for token masking.' }
  if ($token -isnot [string] -or !$token) { throw 'Missing token in the active service claim.' }
}

function Add-Text([string]$name, [string]$text) {
  $writer = [IO.StreamWriter]::new($archive.CreateEntry($name).Open())
  try { $writer.Write($text) } finally { $writer.Dispose() }
  $notes.Add($name)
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

function Export-Files([string]$directory, [string]$folder, [string]$pattern, [switch]$Journals) {
  $source = Get-Source $directory
  if (!$source -or !$source.PSIsContainer) { return }
  $files = Get-ChildItem -LiteralPath $source.FullName -File | Where-Object {
    $_.Name -match $pattern -and $_.LastWriteTimeUtc -ge $since -and
      !($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
  }
  if ($Journals) { $files = $files | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 3 }
  foreach ($file in $files) {
    $name = "$folder/$($file.Name)"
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
    } catch { $notes.Add("Skipped unreadable $name"); continue }
    if ($Journals) {
      Add-Text "$folder/$($file.BaseName).summary.json" (Get-JournalSummary $file $text $size $sampled)
    } else {
      if ($token) { $text = $text.Replace($token, '<redacted>') }
      Add-Text $name ($text -replace '(?:\bBearer[ \t]+|sk-|ghp_)[A-Za-z0-9._~+/=-]+', '<redacted>')
    }
  }
}

$stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$base = Join-Path $Destination "pe-diagnostics-$stamp"
[IO.Directory]::CreateDirectory($Destination) | Out-Null
$archive = [IO.Compression.ZipFile]::Open("$base.tmp", 'Create')
try {
  try {
    # Flat, anchored names only. No configuration, credentials, screenshots or raw journals.
    $hostLogs = 'host\.log(?:\.\d+\.txt|(?:\.txt)?(?:\.\d+)?)'
    Export-Files "$product/logs" 'product/logs' "^($hostLogs|(revit|tray)\.log\.txt)$"
    Export-Files "$product/state/service" 'state/service' "^$hostLogs$"
    $stalls = 'state/PeaServer/userdata/logs'
    Export-Files "$product/$stalls" $stalls '^event-loop-stalls\.ndjson(?:\.\d+)?$'
    foreach ($year in 2023..2026) {
      Export-Files "Autodesk/Revit/Autodesk Revit $year/Journals" "revit/$year" '^journal\.\d{4,8}\.txt$' -Journals
    }
    $summary = @(
      "# Pe.Tools diagnostics, last $Days days"
      'Review logs for private data before sharing. Token masking is best effort.'
      'Journal timings include links. A missing exit marker alone does not prove a crash.'
      ''
      $notes
    ) -join [Environment]::NewLine
    Add-Text 'SUMMARY.md' $summary
  } finally { $archive.Dispose() }
  [IO.File]::WriteAllText("$base.SUMMARY.md", $summary)
  [IO.File]::Move("$base.tmp", "$base.zip")
} finally {
  if ([IO.File]::Exists("$base.tmp")) { [IO.File]::Delete("$base.tmp") }
}
$zip = Get-Item -LiteralPath "$base.zip"
Write-Output ("DONE: {0} ({1:N1} MB) -> {2}" -f $zip.Name, ($zip.Length / 1MB), $Destination)
