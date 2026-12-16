<#
.SYNOPSIS
  Exports selected Pe.Tools diagnostics to a redacted ZIP and a summary.

.DESCRIPTION
  Collects named evidence without requesting the host, opening browsers, or walking state trees.
  Copy this script, Export-Privacy.ps1 and Export-KnownSecrets.ps1 to the firm home's Pods/pe-diagnostics/tools folder.

  Windows PowerShell 5.1 compatible. Run:
    powershell -NoProfile -ExecutionPolicy Bypass -File "<this file>"
  Optional: -Destination <folder> (default: the firm home's Diagnostics folder), -Days <n> (default 7).
#>
param(
  [string]$Destination,
  $Days = 7,
  # A text file (log) larger than this keeps only its newest bytes.
  $MaxFileBytes = 40MB,
  # Maximum size of a screenshot.
  $MaxBinaryBytes = 250MB,
  $MaxFullTextBytes = 64MB,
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
  if (!$Destination) { throw 'Supply an explicit destination for a fixture export.' }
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
  $target = Protect-ExportPath (Join-Path $stage $relative)
  $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $bytes = New-Object byte[] ([int]$stream.Length)
    $length = Read-Chunk $stream $bytes 0 $bytes.Length
  } finally { $stream.Dispose() }
  $encoding = Get-TextEncoding $bytes ([Math]::Min(4096, $length))
  if (!$encoding) { Note 'Skipped a non-text input in a text evidence location.'; return }
  $content = $encoding.GetString($bytes, 0, $length).TrimStart([char]0xFEFF)
  if ($Config) { $content = ConvertTo-ConfigSummary $content ([IO.Path]::GetFileName($path)) }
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
if (!$credentialInventory.verified) { Note 'Limited export. Provider inventory was missing or stale, so raw logs were withheld.' }
foreach ($message in @($inventoryNotes) + @($privacyRepairs)) { Note $message }
Note ("collected in {0:N0}s" -f ((Get-Date) - $started).TotalSeconds)
$summary = @(
  '# Pe.Tools diagnostics',
  "- Exported: $($started.ToString('s')) local, last $Days days",
  '- Includes available update records, configuration summaries and screenshots. Raw logs require a verified provider inventory.',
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
