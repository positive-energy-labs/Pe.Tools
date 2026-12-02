<#
.SYNOPSIS
  Collects everything useful for debugging Pe.Tools on this machine into one redacted zip on the firm drive.

.DESCRIPTION
  Collects named evidence without requesting the host, opening browsers, or walking state trees.
  Copy this script, Export-Privacy.ps1 and Export-KnownSecrets.ps1 to the firm home's Pods/pe-diagnostics/tools folder.

  Windows PowerShell 5.1 compatible. Run:
    powershell -NoProfile -ExecutionPolicy Bypass -File "<this file>"
  Optional: -Destination <folder> (default: the firm home's Diagnostics folder), -Days <n> (default 7).
#>
param(
  [string]$Destination,
  [int]$Days = 7,
  # A text file (log) larger than this keeps only its newest bytes.
  [ValidateRange(1024, 67108864)][long]$MaxFileBytes = 40MB,
  # Maximum size of a screenshot.
  [ValidateRange(1024, 268435456)][long]$MaxBinaryBytes = 250MB,
  [ValidateRange(1024, 67108864)][long]$MaxFullTextBytes = 64MB,
  [string]$FixtureRoot
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Protect-ExportName([string]$name) {
  (Protect-ExportText $name) -replace '<redacted>', '_redacted_'
}
function Protect-ExportPath([string]$path) {
  Join-Path $stage (Protect-ExportName $path.Substring($stage.Length + 1))
}
function Get-ConfigShape($node, [string]$key) {
  if ($null -eq $node) { return @{ type = 'null' } }
  if ($node -is [string]) {
    $result = @{ type = 'string' }
    if ($key -in 'defaultMode','approval_policy','sandbox_mode','model_reasoning_effort' -and
        $node -cin 'default','plan','acceptEdits','dontAsk','bypassPermissions','untrusted','on-request','never',
          'read-only','workspace-write','danger-full-access','none','low','medium','high','xhigh') { $result.value = $node }
    return $result
  }
  if ($node -is [array]) {
    $items = foreach ($item in $node) { Get-ConfigShape $item }
    return @{ type = 'array'; length = $node.Length; items = @($items) }
  }
  if ($node -is [Collections.IDictionary] -or $node -is [pscustomobject]) {
    $fields = [ordered]@{}
    if ($node -is [Collections.IDictionary]) {
      foreach ($name in $node.Keys) { $fields[$name] = Get-ConfigShape $node[$name] $name }
    } else {
      foreach ($property in $node.PSObject.Properties) { $fields[$property.Name] = Get-ConfigShape $property.Value $property.Name }
    }
    return @{ type = 'object'; fields = $fields }
  }
  if ($node -is [bool] -or $node -is [ValueType]) {
    return @{ type = $(if ($node -is [bool]) { 'boolean' } else { 'number' }) }
  }
  @{ type = 'literal' }
}
function ConvertTo-ConfigSummary([string]$text, [string]$extension) {
  if ($extension -eq '.toml') {
    $rows = foreach ($entry in Get-CodexConfig $text) {
      @{ path = $entry.path; shape = (Get-ConfigShape $entry.node $entry.path[-1]) }
    }
    return (ConvertTo-Json -InputObject @($rows) -Depth 80)
  }
  try { $document = ConvertFrom-Json -InputObject $text -ErrorAction Stop }
  catch { return '{"status":"Could not parse configuration as JSON."}' }
  ConvertTo-Json -InputObject (Get-ConfigShape $document) -Depth 80
}

function Invoke-DiagnosticsExport {
$started = Get-Date
$since = $started.AddDays(-$Days)
$stamp = $started.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$local = $env:LOCALAPPDATA
$user = $env:USERPROFILE
$temp = $env:TEMP
if ($FixtureRoot) {
  $fixture = (Resolve-Path -LiteralPath $FixtureRoot).Path
  $local = Join-Path $fixture 'local'
  $user = Join-Path $fixture 'user'
  $temp = Join-Path $fixture 'temp'
  if (!$Destination) { throw 'Supply an explicit destination for a fixture export.' }
}
$product = Join-Path $local 'Positive Energy\Pe.Tools'
$state = Join-Path $product 'state'
$manifest = Read-DiagnosticHomes $state $fixture
Import-DiagnosticSecrets $state $user $manifest $fixture
$who = (Protect-ExportName ($env:USERNAME + '-' + $env:COMPUTERNAME)) -replace '[^A-Za-z0-9_.-]', '_'
$name = Protect-ExportName "pe-diagnostics-$who-$stamp"
$collectionRoots = if ($fixture) { @($fixture) } else { @($product, $local, $temp) }
# A unique short path leaves room for long Codex session paths, including simultaneous exports.
$temp = (New-Item -ItemType Directory -Path $temp -Force).FullName
if ($fixture -and !(Resolve-DiagnosticPath $temp @($fixture))) { throw 'The fixture temp directory is outside the fixture.' }
$temp = [PeDiagnostics.ExactSecrets]::RealPath($temp)
$zip = Join-Path $temp "ped-$stamp.zip"
$stage = (New-Item -ItemType Directory -Path (Join-Path $temp "ped-$stamp")).FullName
try {
$log = Join-Path $stage '_export-log.txt'
function Note([string]$text) {
  $line = Protect-ExportText ('[' + (Get-Date).ToString('HH:mm:ss') + '] ' + $text)
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
  Write-Output $line
}

function Export-TextFile([string]$source, [string]$relative, [long]$limit, [switch]$Config) {
  $path = Resolve-DiagnosticPath $source $collectionRoots
  if (!$path -or $path -ine [IO.Path]::GetFullPath($source)) { return }
  $target = Protect-ExportPath (Join-Path $stage $relative)
  $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $bytes = New-Object byte[] ([int]$stream.Length)
    $length = Read-Chunk $stream $bytes 0 $bytes.Length
  } finally { $stream.Dispose() }
  $encoding = Get-TextEncoding $bytes ([Math]::Min(4096, $length))
  if (!$encoding) { Note 'Skipped a non-text input in a text evidence location.'; return }
  $content = $encoding.GetString($bytes, 0, $length).TrimStart([char]0xFEFF)
  if ($Config) { $content = ConvertTo-ConfigSummary $content ([IO.Path]::GetExtension($path)) }
  $safe = [Text.Encoding]::UTF8.GetBytes((Protect-ExportText $content))
  $offset = 0
  if ($safe.Length -gt $limit) {
    if ($Config) { Note 'Skipped an oversized configuration summary.'; return }
    $target += '.tail'
    $offset = [int]($safe.Length - $limit)
    if ($safe[$offset - 1] -ne 10) {
      $next = [Array]::IndexOf($safe, [byte]10, $offset)
      $offset = if ($next -ge 0) { $next + 1 } else { $safe.Length }
    }
  }
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
  $output = [IO.File]::Create($target)
  try { $output.Write($safe, $offset, $safe.Length - $offset) } finally { $output.Dispose() }
}

function Export-NamedText([string]$source, [string]$relative, [string]$names, [long]$limit = $MaxFileBytes) {
  $directory = Resolve-DiagnosticPath $source $collectionRoots
  if (!$directory -or $directory -ine [IO.Path]::GetFullPath($source)) { return }
  foreach ($item in Get-ChildItem -LiteralPath $directory -File -Force) {
    if ($item.Name -match $names -and $item.LastWriteTime -ge $since -and
        !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      Export-TextFile $item.FullName (Join-Path $relative $item.Name) $limit
    }
  }
}

function Export-Screenshots([string]$source, [string]$relative, [string]$names) {
  $directory = Resolve-DiagnosticPath $source $collectionRoots
  if (!$directory -or $directory -ine [IO.Path]::GetFullPath($source)) { return }
  foreach ($image in Get-ChildItem -LiteralPath $directory -File -Filter '*.png') {
    if ($image.Name -notmatch $names -or $image.Length -gt $MaxBinaryBytes -or
        $image.LastWriteTime -lt $since -or ($image.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $imagePath = Resolve-DiagnosticPath $image.FullName $collectionRoots
    if (!$imagePath -or $imagePath -ine $image.FullName) { continue }
    $pixels = [PeDiagnostics.ExactSecrets]::PngImage([IO.File]::ReadAllBytes($imagePath))
    if (!$pixels) { continue }
    $target = Protect-ExportPath (Join-Path $stage (Join-Path $relative $image.Name))
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    [IO.File]::WriteAllBytes($target, $pixels)
  }
}

# These locations and names are the archive's evidence boundary. Never traverse a profile or engine home.
Export-NamedText (Join-Path $product 'logs') 'product\logs' '^(?:host|pea)(?:[-.][\w.-]+)?\.log(?:\.txt)?(?:\.\d+)?$'
Export-NamedText (Join-Path $state 't3\userdata\logs') 'state\t3\logs' '^[\w.-]+\.(?:log|jsonl)(?:\.\d+)?$'
Export-NamedText (Join-Path $state 'service') 'state\service' '^host(?:[-.][\w.-]+)?\.log(?:\.txt)?(?:\.\d+)?$'
Export-NamedText $state 'state' '^(?:host-update\.json|install\.json|msi-bootstrap\.log)$'
Export-NamedText (Join-Path $state 'install') 'state\install' '^(?:receipt|install)\.json$'
Export-NamedText (Join-Path $state 'msi-bootstrap') 'installer\bootstrap' '^[\w.-]+\.log$' $MaxFullTextBytes
$updates = Join-Path $local 'Pe.Revit.Sdk\sessions\receipts\_update'
Export-NamedText $updates 'update-receipts\dir' '^[a-f0-9-]+[.\d-]*\.(?:started|done|failed|waiting|handoff)\.json(?:\.(?:timings\.json|legs\.jsonl))?$'
Export-NamedText $updates 'installer\update' '^[a-f0-9-]+[.\d-]*\.started\.json\.msi\.log$' $MaxFullTextBytes

$browser = Resolve-DiagnosticPath (Join-Path $state 'browser') $collectionRoots
if ($browser -and $browser -ieq (Join-Path $state 'browser')) {
  foreach ($session in Get-ChildItem -LiteralPath $browser -Directory -Force) {
    if ($session.Attributes -band [IO.FileAttributes]::ReparsePoint -or $session.Name -notmatch '^[\w.-]+$' -or
        !(Test-Path -LiteralPath (Join-Path $session.FullName 'session.json') -PathType Leaf)) { continue }
    $relative = Join-Path 'state\browser' $session.Name
    Export-NamedText $session.FullName $relative '^(?:session\.json|terminal\.json|closing\.json|created-targets\.json|attached-guardian\.json|lifecycle-timeline\.jsonl|operations\.jsonl|worker-error\.txt)$'
    Export-Screenshots $session.FullName $relative '^[\w.-]+\.png$'
  }
}

Export-Screenshots (Join-Path $state 'captures\blobs') 'state\captures\blobs' '^[a-f0-9]{64}\.png$'

# Config sources were resolved against their own explicitly authorized homes during inventory.
$collectionRoots = @($collectionRoots) + @($manifest.codex) + @($manifest.claude) +
  @($manifest.claudeConfigFiles | ForEach-Object { [IO.Path]::GetDirectoryName($_) }) + @($user)
$index = 0
foreach ($path in $engineConfigs | Sort-Object) {
  $index++
  Export-TextFile $path ("config\{0:D3}-{1}.summary.json" -f $index, [IO.Path]::GetFileName($path)) $MaxFullTextBytes -Config
}
foreach ($message in @($inventoryNotes) + @($privacyRepairs)) { Note $message }
Note ("collected in {0:N0}s" -f ((Get-Date) - $started).TotalSeconds)
$summary = @(
  '# Pe.Tools diagnostics',
  "- Exported: $($started.ToString('s')) local, last $Days days",
  '- Evidence includes Pea and host logs, installer and browser records, configuration shapes, and screenshots.',
  '- Unknown secrets in log text are detected best-effort. Screenshots may show information visible on screen.',
  '', '## Export log', '', (Get-Content -LiteralPath $log -Raw)
) -join [Environment]::NewLine
[IO.File]::WriteAllText((Join-Path $stage 'SUMMARY.md'), (Protect-ExportText $summary))

Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, 'Optimal', $false)
Assert-CleanArchive $zip
if ((Test-Known "$name.zip") -or (Test-Known "$name.SUMMARY.md")) { throw 'A publication name failed the diagnostic privacy audit.' }
$zipBytes = (Get-Item -LiteralPath $zip).Length

if (!$Destination) {
  if ($manifest.firm) { $Destination = Join-Path $manifest.firm 'Diagnostics' }
  else { $Destination = Join-Path $user 'Desktop' }
}
[IO.Directory]::CreateDirectory($Destination) | Out-Null
Copy-Item -LiteralPath $zip -Destination (Join-Path $Destination "$name.zip") -Force -ErrorAction Stop
Copy-Item -LiteralPath (Join-Path $stage 'SUMMARY.md') -Destination (Join-Path $Destination "$name.SUMMARY.md") -Force -ErrorAction Stop
Write-Output ("DONE: {0} ({1:N1} MB) -> {2}" -f "$name.zip", ($zipBytes / 1MB), $Destination)
} finally {
  # Remove only this export's paths.
  if ([IO.Path]::GetDirectoryName($stage) -eq $temp -and [IO.Path]::GetFileName($stage) -eq "ped-$stamp" -and
      [PeDiagnostics.ExactSecrets]::RealPath($stage) -ieq $stage) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
}
}

# Never let PowerShell print an ErrorRecord's invocation text or raw exception past this boundary.
function Protect-ExportOutput([string]$text) {
  try {
    $safe = Protect-ExportText $text
    if (!(Test-Known $safe)) { return $safe }
  } catch { }
  'A diagnostic message was withheld by the privacy check.'
}
try {
  . (Join-Path $PSScriptRoot 'Export-Privacy.ps1')
  . (Join-Path $PSScriptRoot 'Export-KnownSecrets.ps1')
  $failed = $false
  Invoke-DiagnosticsExport *>&1 | ForEach-Object {
    if ($_ -is [Management.Automation.ErrorRecord]) {
      [Console]::Error.WriteLine((Protect-ExportOutput $_.Exception.Message))
      $failed = $true
    } elseif (!$failed -or $_ -notlike 'DONE:*') {
      Protect-ExportOutput ([string]$_)
    }
  }
  if ($failed) { exit 1 }
} catch {
  $message = Protect-ExportOutput $_.Exception.Message
  [Console]::Error.WriteLine("Diagnostics export failed. $message")
  exit 1
}
