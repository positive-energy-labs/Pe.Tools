<#
.SYNOPSIS
  Exports selected Pe.Tools diagnostics to a redacted ZIP and a summary.

.DESCRIPTION
  Collects named evidence without requesting the host, opening browsers, or walking state trees.
  Copy this script, Export-Privacy.ps1 and Export-KnownSecrets.ps1 to the firm home's Pods/pe-diagnostics/tools folder.

  Windows PowerShell 5.1 compatible. Run:
    powershell -NoProfile -ExecutionPolicy Bypass -File "<this file>"
  Optional: -Destination <folder> (default: the firm home's Diagnostics folder), -Days <n> (default 7).
  Includes summaries of up to three recent Revit journals per year (2023-2026).
  -IncludeRevitJournals adds journal text up to 24 MiB per source, subject to -MaxFileBytes.
  This switch saves only to %LOCALAPPDATA%\Pe.Diagnostics-Review. Omit -Destination.
  Review before sharing. Paths, commands, customer data and unknown secrets may remain.
#>
param(
  [string]$Destination,
  $Days = 7,
  # A text file (log) larger than this keeps only its newest bytes.
  $MaxFileBytes = 40MB,
  # Maximum size of a screenshot.
  $MaxBinaryBytes = 250MB,
  $MaxFullTextBytes = 64MB,
  [string]$FixtureRoot,
  [switch]$IncludeRevitJournals
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Protect-ExportName([string]$name) {
  (Protect-ExportText $name) -replace '<redacted>', '_redacted_'
}
function Protect-ExportPath([string]$path) {
  Join-Path $stage (Protect-ExportName $path.Substring($stage.Length + 1))
}
# Only documented keys at these paths survive. Map keys (servers, headers, env) are data.
$configKeys = @{
  claude = @('permissions','permissions.defaultMode','permissions.allow','permissions.deny','permissions.ask',
    'env','mcpServers','enabledPlugins','hooks','model','includeCoAuthoredBy','enableAllProjectMcpServers')
  mcp = @('mcpServers','mcp_servers')
  claudeUser = @('mcpServers','projects')
  codex = @('approval_policy','sandbox_mode','model_reasoning_effort','model','model_provider','model_providers',
    'developer_instructions','cli_auth_credentials_store','mcp_servers','shell_environment_policy',
    'shell_environment_policy.exclude','shell_environment_policy.include_only','features')
}
$configEnums = @{
  'claude:permissions.defaultMode' = @('default','plan','acceptEdits','dontAsk','bypassPermissions','auto')
  'codex:approval_policy' = @('untrusted','on-failure','on-request','never')
  'codex:sandbox_mode' = @('read-only','workspace-write','danger-full-access')
  'codex:model_reasoning_effort' = @('none','minimal','low','medium','high','xhigh')
}
function Get-ConfigShape($node, [string]$kind, [string]$path = '') {
  if ($null -eq $node) { return @{ type = 'null' } }
  if ($node -is [string]) {
    $result = @{ type = 'string' }
    if ($node -cin $configEnums["${kind}:$path"]) { $result.value = $node }
    return $result
  }
  if ($node -is [array]) { return @{ type = 'array'; length = $node.Length } }
  if ($node -is [bool]) { return @{ type = 'boolean' } }
  if ($node -is [ValueType]) { return @{ type = 'number' } }
  if ($node -is [Collections.IDictionary] -or $node -is [pscustomobject]) {
    $fields = [ordered]@{}
    $hidden = [Collections.Generic.List[object]]::new()
    $keys = if ($node -is [Collections.IDictionary]) { $node.Keys } else { $node.PSObject.Properties.Name }
    foreach ($name in $keys) {
      $value = if ($node -is [Collections.IDictionary]) { ,$node[$name] } else { ,$node.PSObject.Properties[$name].Value }
      $child = if ($path) { "$path.$name" } else { $name }
      if (!$name.Contains('.') -and $child -cin $configKeys[$kind]) {
        $fields[$name] = Get-ConfigShape $value $kind $child
      } else {
        $hidden.Add((Get-ConfigShape $value $kind '<key>'))
      }
    }
    if ($hidden.Count) { $fields['<key>'] = @{ count = $hidden.Count; shapes = $hidden.ToArray() } }
    return @{ type = 'object'; fields = $fields }
  }
  @{ type = 'literal' }
}
function ConvertTo-ConfigSummary([string]$text, [string]$fileName) {
  if ($fileName -eq 'config.toml') {
    $document = [ordered]@{}
    foreach ($entry in Get-CodexConfig $text -IncludeArrayTables) {
      $object = $document
      for ($i = 0; $i -lt $entry.path.Length - 1; $i++) {
        $key = $entry.path[$i]
        if (!$object.Contains($key)) { $object[$key] = [ordered]@{} }
        $object = $object[$key]
        if ($object -is [array]) { $object = $object[-1] }
      }
      $key = $entry.path[-1]
      if ($entry.arrayTable) {
        if (!$object.Contains($key)) { $object[$key] = @() }
        $object[$key] += [ordered]@{}
      } else {
        $object[$key] = $entry.node
      }
    }
    return (ConvertTo-Json -InputObject (Get-ConfigShape $document 'codex') -Depth 80 -Compress)
  }
  try { $document = ConvertFrom-Json -InputObject ('{"root":' + $text + '}') -ErrorAction Stop }
  catch { return '{"status":"Could not parse configuration as JSON."}' }
  $kind = switch ($fileName) {
    '.claude.json' { 'claudeUser' }
    { $_ -in '.mcp.json','pea-mcp.json' } { 'mcp' }
    default { 'claude' }
  }
  ConvertTo-Json -InputObject (Get-ConfigShape $document.root $kind) -Depth 80 -Compress
}

function Assert-ExportRange([string]$parameter, $value, [long]$min, [long]$max) {
  $number = 0L
  if ($value -is [array] -or ![long]::TryParse([string]$value, [ref]$number) -or $number -lt $min -or $number -gt $max) {
    throw "-$parameter must be an integer between $min and $max."
  }
  $number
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

function Invoke-DiagnosticsExport {
$Days = Assert-ExportRange 'Days' $Days 0 3652058
$MaxFileBytes = Assert-ExportRange 'MaxFileBytes' $MaxFileBytes 1024 67108864
$MaxBinaryBytes = Assert-ExportRange 'MaxBinaryBytes' $MaxBinaryBytes 1024 268435456
$MaxFullTextBytes = Assert-ExportRange 'MaxFullTextBytes' $MaxFullTextBytes 1024 67108864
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
  if (!$Destination -and !$IncludeRevitJournals) { throw 'Supply an explicit destination for a fixture export.' }
}
if ($IncludeRevitJournals) {
  # A stale inventory cannot authorize automatic publication of free-form journal text.
  if ($Destination) { throw 'Omit -Destination with -IncludeRevitJournals. Review the local copy before sharing.' }
  if ($local -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($local)).DriveType -ne 'Fixed' -or
      [PeDiagnostics.ExactSecrets]::RealPath($local) -ine $local) { throw 'Journal review requires local app data on a fixed drive.' }
  $Destination = Join-Path $local 'Pe.Diagnostics-Review'
  [IO.Directory]::CreateDirectory($Destination) | Out-Null
  if ([PeDiagnostics.ExactSecrets]::RealPath($Destination) -ine $Destination) { throw 'Journal review requires a local folder without redirection.' }
  $temp = $Destination
}
$product = Join-Path $local 'Positive Energy\Pe.Tools'
$state = Join-Path $product 'state'
$manifest = Read-DiagnosticHomes $state $fixture
$credentialInventory = @{ verified = $null -ne $manifest }
if (!$manifest) {
  # A clean install has no provider inventory. Never infer additional collection roots.
  $manifest = @{ firm = @{ status = 'absent' }; codex = @(); claude = @(); claudeConfigFiles = @() }
}
Import-DiagnosticSecrets $state $user $manifest $fixture
$who = if ($credentialInventory.verified) {
  (Protect-ExportName ($env:USERNAME + '-' + $env:COMPUTERNAME)) -replace '[^A-Za-z0-9_.-]', '_'
} else { 'limited' }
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
  $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $bytes = New-Object byte[] ([int]$stream.Length)
    $length = Read-Chunk $stream $bytes 0 $bytes.Length
  } finally { $stream.Dispose() }
  $encoding = Get-TextEncoding $bytes ([Math]::Min(4096, $length))
  if (!$encoding) { Note 'Skipped a non-text input in a text evidence location.'; return }
  $content = $encoding.GetString($bytes, 0, $length).TrimStart([char]0xFEFF)
  if ($Config) { $content = ConvertTo-ConfigSummary $content ([IO.Path]::GetFileName($path)) }
  Write-TextEvidence $content $relative $limit -Config:$Config
}

function Write-TextEvidence([string]$content, [string]$relative, [long]$limit, [switch]$Config) {
  $target = Protect-ExportPath (Join-Path $stage $relative)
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

function Export-RevitJournals([int]$year) {
  $directory = Join-Path $local "Autodesk\Revit\Autodesk Revit $year\Journals"
  try {
    if ((Resolve-DiagnosticPath $directory $collectionRoots) -ine $directory) { return }
    $recent = Get-ChildItem -LiteralPath $directory -File -Filter 'journal.*.txt' |
      Where-Object { $_.Name -match '^journal\.[0-9]{4,8}\.txt$' -and $_.LastWriteTime -ge $since -and
        !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
      Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 3
  } catch { Note "Could not list Revit $year journals."; return }
  foreach ($item in $recent) {
    $id = $item.BaseName
    try {
      if ((Resolve-DiagnosticPath $item.FullName $collectionRoots) -ine $item.FullName) { continue }
      $stream = [IO.File]::Open($item.FullName, 'Open', 'Read', 'ReadWrite, Delete')
      try {
        $size = $stream.Length
        $sampled = $size -gt 24MB
        $length = if ($sampled) { 12MB } else { [int]$size }
        $bytes = [byte[]]::new($length)
        if ((Read-Chunk $stream $bytes 0 $length) -ne $length) { throw 'Short read.' }
        $encoding = Get-TextEncoding $bytes ([Math]::Min(4096, $length))
        if (!$encoding) { throw 'Non-text journal.' }
        $text = $encoding.GetString($bytes).TrimStart([char]0xFEFF)
        if ($sampled) {
          $stream.Position = $size - $length
          if ((Read-Chunk $stream $bytes 0 $length) -ne $length) { throw 'Short read.' }
          $text += [Environment]::NewLine + $encoding.GetString($bytes)
        }
      } finally { $stream.Dispose() }
    } catch { Note "Skipped unreadable Revit $year $id."; continue }
    $relative = "revit\$year\$id"
    Write-TextEvidence (Get-JournalSummary $item $text $size $sampled) "$relative.summary.json" 64KB
    if ($sampled) { Note "Revit $year $id exceeds 24 MiB. Summary of first and last 12 MiB only." }
    elseif ($IncludeRevitJournals) {
      Write-TextEvidence $text "$relative.txt" $MaxFileBytes
      Note "Revit $year $id summary and redacted journal text."
    } else { Note "Revit $year $id summary." }
  }
}

function Export-NamedText([string]$source, [string]$relative, [string]$names, [long]$limit = $MaxFileBytes,
    [string]$LogKind, [int]$MaxFiles = [int]::MaxValue, [long]$MaxSourceBytes = [long]::MaxValue) {
  $directory = Resolve-DiagnosticPath $source $collectionRoots
  if (!$directory -or $directory -ine [IO.Path]::GetFullPath($source)) { return }
  $index = 0
  foreach ($item in Get-ChildItem -LiteralPath $directory -File -Force) {
    if ($item.Name -match $names -and $item.LastWriteTime -ge $since -and $item.Length -le $MaxSourceBytes -and
        !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $index++
      if ($LogKind -and !$credentialInventory.verified) {
        if ($relative -eq 'state\service' -and $item.Name -match '\.renderer\.json$' -and $item.Length -le 16KB) {
          try {
            $status = ([IO.File]::ReadAllText($item.FullName) | ConvertFrom-Json -ErrorAction Stop).status
            if ($status -is [string] -and $status -cin 'ready','failed') { $renderers[$status]++ }
          } catch { } # Partial observations have no reliable status.
        }
        $target = Protect-ExportPath (Join-Path $stage (Join-Path $relative ("withheld-{0}-{1:D3}.txt" -f $LogKind, $index)))
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::WriteAllText($target, "withheld: credential inventory could not be verified for $LogKind`r`n")
      } else {
        Export-TextFile $item.FullName (Join-Path $relative $item.Name) $limit
      }
      if ($index -ge $MaxFiles) {
        Note "Reached the file limit for $relative."
        break
      }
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
if ($IncludeRevitJournals) {
  Note 'LOCAL REVIEW ONLY. Journal redaction is best effort. Review paths, commands, customer information and secrets before sharing.'
}
foreach ($year in 2023..2026) { Export-RevitJournals $year }
Export-NamedText (Join-Path $product 'logs') 'product\logs' '^(?:(?:host|pea)(?:[-.][\w.-]+)?\.log(?:\.txt)?(?:\.\d+)?|tray\.log\.txt)$' -LogKind 'Pea and host logs'
# The relay log is excluded because raw Cloudflare connector output can contain URL credentials.
$serverLogs = Join-Path $state 'PeaServer\userdata\logs'
Export-NamedText $serverLogs 'state\PeaServer\userdata\logs' '^event-loop-stalls\.ndjson(?:\.\d+)?$' -LogKind 'PeaServer logs'
# Fresh installs lack a provider inventory. Keep useful timing evidence without copying free text.
if (!$credentialInventory.verified) {
  $stalls = Join-Path $serverLogs 'event-loop-stalls.ndjson'
  if ((Resolve-DiagnosticPath $stalls $collectionRoots) -ieq $stalls -and (Get-Item -LiteralPath $stalls).LastWriteTime -ge $since) {
    $count = 0
    $peak = 0
    foreach ($line in Get-Content -LiteralPath $stalls -Tail 1000 -Encoding UTF8) {
      try { $delay = (ConvertFrom-Json -InputObject $line -ErrorAction Stop).delayMaxMs } catch { continue }
      if ($delay -isnot [long] -and $delay -isnot [int] -and $delay -isnot [double] -and $delay -isnot [decimal]) { continue }
      if ($delay -ge 0 -and $delay -le [int]::MaxValue) {
        $count++
        $peak = [Math]::Max([double]$peak, [double]$delay)
      }
    }
    Note "PeaServer stall log, last 1000 lines. Valid samples $count. Peak delay in ms $peak."
  }
}
Export-NamedText (Join-Path $state 'service') 'state\service' '^host(?:[-.][\w.-]+)?\.log(?:\.txt)?(?:\.\d+)?$' -LogKind 'host service logs'
$renderers = @{ ready = 0; failed = 0 }
Export-NamedText (Join-Path $state 'service') 'state\service' '^host\.json\.(?:[0-9]+\.(?:unpack|revit)|[a-f0-9-]{36}\.renderer)\.json$' -LogKind 'host startup observations'
if ($renderers.ready + $renderers.failed) {
  Note "Tray startup observations. Ready $($renderers.ready). Failed $($renderers.failed)."
}
Export-NamedText $state 'state' '^(?:host-update\.json|install\.json)$'
Export-NamedText $state 'state' '^msi-bootstrap\.log$' -LogKind 'installer logs'
Export-NamedText (Join-Path $state 'install') 'state\install' '^(?:receipt|install)\.json$'
Export-NamedText (Join-Path $state 'msi-bootstrap') 'installer\bootstrap' '^[\w.-]+\.log$' $MaxFullTextBytes -LogKind 'installer logs'
# K6 exception per root's diagnostics-seam ruling (RULES.md, 2026-12-03 ~04:45 CST).
# Tools exports and redacts its own free-form SDK logs.
# Update receipts and MSI logs are in the files store. The registry holds per-session rows.
$updates = Join-Path $local 'Pe.Revit.Sdk\sessions\receipts\_update'
Export-NamedText $updates 'update-receipts\dir' '^[a-f0-9-]+[.\d-]*\.(?:started|done|failed|waiting|handoff)\.json(?:\.(?:timings\.json|legs\.jsonl))?$'
Export-NamedText $updates 'installer\update' '^[a-f0-9-]+[.\d-]*\.started\.json\.msi\.log$' $MaxFullTextBytes -LogKind 'installer logs'
$receiptDirectory = Resolve-DiagnosticPath $updates $collectionRoots
if ($receiptDirectory -and $receiptDirectory -ieq $updates) {
  foreach ($steps in Get-ChildItem -LiteralPath $receiptDirectory -Directory -Filter '*.started.json.legs' -Force) {
    if ($steps.Attributes -band [IO.FileAttributes]::ReparsePoint -or
        $steps.Name -notmatch '^[a-f0-9-]{36}\.[0-9]+-[0-9]+\.started\.json\.legs$') { continue }
    Export-NamedText $steps.FullName (Join-Path 'update-receipts\dir' $steps.Name) '^[0-9]{10}\.json$' -MaxFiles 1024 -MaxSourceBytes 128KB
  }
}

$browser = Resolve-DiagnosticPath (Join-Path $state 'browser') $collectionRoots
if ($browser -and $browser -ieq (Join-Path $state 'browser')) {
  foreach ($session in Get-ChildItem -LiteralPath $browser -Directory -Force) {
    if ($session.Attributes -band [IO.FileAttributes]::ReparsePoint -or $session.Name -notmatch '^[\w.-]+$' -or
        !(Test-Path -LiteralPath (Join-Path $session.FullName 'session.json') -PathType Leaf)) { continue }
    $relative = Join-Path 'state\browser' $session.Name
    Export-NamedText $session.FullName $relative '^(?:session\.json|terminal\.json|closing\.json|created-targets\.json|attached-guardian\.json)$'
    Export-NamedText $session.FullName $relative '^(?:lifecycle-timeline\.jsonl|operations\.jsonl|worker-error\.txt)$' -LogKind 'browser logs'
    Export-Screenshots $session.FullName $relative '^[\w.-]+\.png$'
  }
}

Export-Screenshots (Join-Path $state 'captures\blobs') 'state\captures\blobs' '^[a-f0-9]{64}\.png$'

# Config sources were resolved against their own explicitly authorized homes during inventory.
$collectionRoots = @($collectionRoots) + @(
  @($manifest.codex.path) + @($manifest.claude.path) + @($user) | Where-Object { $_ }
) + @($manifest.claudeConfigFiles.path | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetDirectoryName($_) })
$index = 0
foreach ($path in $engineConfigs | Sort-Object) {
  $index++
  Export-TextFile $path ("config\{0:D3}-{1}.summary.json" -f $index, [IO.Path]::GetFileName($path)) $MaxFullTextBytes -Config
}
if (!$credentialInventory.verified) { Note 'Limited export. Provider inventory was missing or stale, so product and installer logs were withheld.' }
foreach ($message in @($inventoryNotes) + @($privacyRepairs)) { Note $message }
Note ("collected in {0:N0}s" -f ((Get-Date) - $started).TotalSeconds)
$summary = @(
  '# Pe.Tools diagnostics',
  "- Exported: $($started.ToString('s')) local, last $Days days",
  '- Includes available update records, configuration summaries and screenshots. Product logs require a verified provider inventory.',
  '- Revit 2023-2026 summaries cover up to three recent journals per year. Open timings include links. Missing exit markers alone do not prove a crash.',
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
  # The shared Pod lives under the firm home even when the host has never written a homes manifest.
  if ($PSScriptRoot -match '\\Pods\\pe-diagnostics\\tools$') {
    $Destination = Join-Path ([IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))) 'Diagnostics'
  }
  elseif ($credentialInventory.verified -and $manifest.firm.status -ceq 'present' -and (Test-Path -LiteralPath $manifest.firm.path -PathType Container)) { $Destination = Join-Path $manifest.firm.path 'Diagnostics' }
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
  if ($args.Count) { throw 'Unrecognized diagnostics arguments.' }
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
