param([Parameter(Mandatory)][string]$Root, [string]$Exporter)
$ErrorActionPreference = 'Stop'
if (!$Exporter) { $Exporter = Join-Path $PSScriptRoot 'Export-PeDiagnostics.ps1' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
if (Test-Path -LiteralPath $Root) { throw 'Supply a new directory for the synthetic fixture.' }
$local = Join-Path $Root 'local'
$product = 'local/Positive Energy/Pe.Tools'
$sdk = 'local/Pe.Revit.Sdk'
$update = "$sdk/sessions/receipts/_update"

function Plant([string]$path, [string]$text, $encoding) {
  $full = Join-Path $Root $path
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($full)) | Out-Null
  if ($encoding) { [IO.File]::WriteAllText($full, $text, $encoding) } else { [IO.File]::WriteAllText($full, $text) }
}

$token = '11111111-2222-4333-8444-555555555555'
$bridge = 'fixture-bridge-token-0001'
$lock = '0123456789abcdef0123456789abcdef'
$id = '99999999-8888-4777-8666-555555555555'
$expected = @{}
# Source path, ZIP entry, planted text, expected text (omitted: unchanged).
function Keep([string]$path, [string]$entry, [string]$text, [string]$want = $text, $encoding) {
  Plant $path $text $encoding
  $expected[$entry] = $want
}

Keep "$product/logs/host.log.txt" 'product/logs/host.log.txt' "ready $token Bearer fixture-bearer.123 sk-proj-fixture-key ghp_fixture123" 'ready <redacted> <redacted> <redacted> <redacted>'
Keep "$product/logs/host.log.1.txt" 'product/logs/host.log.1.txt' "previous boot task-123 lock $lock bridge $bridge" 'previous boot task-123 lock <redacted> bridge <redacted>'
Keep "$product/logs/revit.log.txt" 'product/logs/revit.log.txt' 'document opened'
Keep "$product/logs/host-fatal.jsonl" 'product/logs/host-fatal.jsonl' '{"code":"process.uncaught","access_token":"fixture-access-value"}' '{"code":"process.uncaught","access_token":"<redacted>"}'
Keep "$product/product.payloads.json" 'product/product.payloads.json' '{"version":"0.7.47"}'
Keep "$product/state/service/host.log" 'state/service/host.log' "supervisor spawning x-pe-service-token: $token" 'supervisor spawning x-pe-service-token: <redacted>'
Keep "$product/state/service/host.install-start.json" 'state/service/host.install-start.json' '{"outcome":"not-observed"}'
Keep "$product/state/service/host.json.42.unpack.json" 'state/service/host.json.42.unpack.json' '{"ms":12}'
Keep "$product/state/install/last-converge.json" 'state/install/last-converge.json' '{"ok":false}'
Keep "$product/state/install/attempts/a.jsonl" 'state/install/attempts/a.jsonl' '{"attempt":1}'
Keep "$product/state/PeaServer/userdata/logs/event-loop-stalls.ndjson" 'state/PeaServer/userdata/logs/event-loop-stalls.ndjson' '{"delayMaxMs":5315}'
Keep "$update/$id.1-2.started.json" "sdk/sessions/receipts/_update/$id.1-2.started.json" "{`"requestId`":`"$id`"}"
Keep "$update/$id.1-2.started.json.timings.json" "sdk/sessions/receipts/_update/$id.1-2.started.json.timings.json" '{"timings":[]}'
Keep "$update/$id.1-2.started.json.legs.jsonl" "sdk/sessions/receipts/_update/$id.1-2.started.json.legs.jsonl" '{"name":"install","exitCode":1603}'
Keep "$update/$id.1-2.started.json.legs/0000000001.json" "sdk/sessions/receipts/_update/$id.1-2.started.json.legs/0000000001.json" '{"name":"install","status":"failed","exitCode":1603}'
Keep "$update/$id.1-2.started.json.msi.log" "sdk/sessions/receipts/_update/$id.1-2.started.json.msi.log" "Pe.Tools Bearer fixture-msi-bearer value 1603" 'Pe.Tools <redacted> value 1603' ([Text.Encoding]::Unicode)
Keep "$sdk/sessions/updates/$id.plan.json" "sdk/sessions/updates/$id.plan.json" "{`"planId`":`"$id`"}"
Keep "$sdk/sessions/updates/$id.progress.json" "sdk/sessions/updates/$id.progress.json" "{`"requestId`":`"$id`",`"exitCode`":1603}"
Keep "$sdk/sessions/updates/$id.progress.json.msi.log" "sdk/sessions/updates/$id.progress.json.msi.log" "Pe.Tools PublicKeyToken=b77a5c561934e089 $bridge" 'Pe.Tools PublicKeyToken=b77a5c561934e089 <redacted>' ([Text.Encoding]::Unicode)
Keep "$sdk/sessions/receipts/dev-1/$id.terminal.json" "sdk/sessions/receipts/dev-1/$id.terminal.json" '{"document":"C:\\jobs\\private-project.rvt"}' '{"document":"C:\\jobs\\<model>.rvt"}'
Keep "$sdk/sessions/4242.json" 'sdk/sessions/4242.json' "{`"pid`":4242,`"token`":`"$bridge`"}" '{"pid":4242,"token":"<redacted>"}'
Keep "$sdk/sessions/4242.events.jsonl" 'sdk/sessions/4242.events.jsonl' '{"event":"payload-load-failed"}'
Keep "$sdk/sessions/seat-3.json" 'sdk/sessions/seat-3.json' '{"pid":7}'
Keep "$sdk/sessions/dialog-observations/d1.json" 'sdk/sessions/dialog-observations/d1.json' '{"title":"Security"}'
Keep "$sdk/sessions/old-row/failure.json" 'sdk/sessions/old-row/failure.json' '{"code":"session.failed"}'
Keep "$sdk/registry/dev-2/launch.json" 'sdk/registry/dev-2/launch.json' '{"outcome":"timeout"}'
Keep 'local/Temp/MSI1a2b.LOG' 'installer/temp/MSI1a2b.LOG' 'Product: Pe.Tools -- Installation failed.' 'Product: Pe.Tools -- Installation failed.' ([Text.Encoding]::Unicode)
Plant 'local/Autodesk/Revit/Autodesk Revit 2026/Journals/journal.0123.txt' @"
' Release: 2026.1
' 1.250! 1:<FormOrAbandon::openFromModelPath private-project.rvt
fatal error
"@
$expected['revit/2026/journal.0123.summary.json'] = $null

$addins = 'roaming/Autodesk/Revit/Addins'
$ours = '<RevitAddIns><AddIn><Assembly>bin\Pe.App.dll</Assembly></AddIn></RevitAddIns>'
$gone = '<RevitAddIns><AddIn><Assembly>gone\Pe.App.dll</Assembly></AddIn></RevitAddIns>'
Plant "$addins/2026/Pe.Tools.addin" $ours
Plant "$addins/2026/Pe.Tools.duplicate.addin" $gone
Plant "$addins/2026/bin/Pe.App.dll" 'x'
Plant "$addins/2025/Other.addin" '<Assembly>excluded.dll</Assembly>'
Plant 'outside/Pe.Linked.addin' 'excluded'
$listed = foreach ($file in "2025/Other.addin", "2026/Pe.Tools.addin", "2026/Pe.Tools.duplicate.addin") {
  $item = Get-Item -LiteralPath (Join-Path $Root "$addins/$file")
  "$file $($item.Length) bytes $($item.LastWriteTimeUtc.ToString('o'))"
  if ($file -like '*/Pe.Tools.addin') { '  assembly bin\Pe.App.dll exists=True' }
  if ($file -like '*duplicate*') { '  assembly gone\Pe.App.dll exists=False' }
}
$expected['revit/addins.txt'] = $listed -join "`r`n"

foreach ($file in '.env', 'auth.json', 'tokens.json', 'host.context', 'host.log.pem', 'secrets/host.log',
    'aps-auth/host.log', 'host.log.bak', 'host-activity.log.txt', 'shot.png') { Plant "$product/logs/$file" 'excluded' }
foreach ($file in 'service/host.context', 'aps-auth/tokens.json', 'aps-auth/credentials.json', 'captures/blobs/a.png',
    'browser/s/session.json', 'PeaServer/userdata/logs/relay-client.log', 'PeaServer/userdata/logs/server.trace.ndjson') {
  Plant "$product/state/$file" 'excluded'
}
Plant "$product/state/service/host.lock" "{`"pid`":1,`"token`":`"$lock`",`"note`":`"excluded`"}"
Plant "$product/tray-webview/EBWebView/Default/Cookies" 'excluded'
Plant "$sdk/rider-bridge.token" 'excluded'
Plant "$sdk/registry/dev-2/docs.json" 'excluded'
Plant 'local/Temp/MSI9f.LOG' 'another product, excluded'
Plant "$product/logs/host.log.2.txt" 'expired'
[IO.File]::SetLastWriteTimeUtc((Join-Path $Root "$product/logs/host.log.2.txt"), [DateTime]::UtcNow.AddDays(-8))
Plant 'outside/msi.log' 'excluded'
Plant 'outside/0000000001.json' 'excluded'
function Link([string]$path, [string]$target) {
  New-Item -ItemType Junction -Path (Join-Path $Root $path) -Target (Join-Path $Root $target) | Out-Null
}
Link "$product/state/msi-bootstrap" 'outside'
Link "$addins/2024" 'outside'
Link "$update/linked.started.json.legs" 'outside'
Plant "$product/logs/tray.log.txt" 'excluded'

$claims = [ordered]@{
  valid = "{`"token`":`"$token`"}"
  missing = $null
  corrupt = "{`"token`":`"$token`", truncated"
  tokenless = '{"port":5180}'
}
$held = [IO.File]::Open((Join-Path $Root "$product/logs/tray.log.txt"), 'Open', 'ReadWrite', 'None')
try {
  foreach ($case in $claims.Keys) {
    $claim = Join-Path $Root "$product/state/service/host.json"
    Remove-Item -LiteralPath $claim -ErrorAction SilentlyContinue
    if ($claims[$case]) { [IO.File]::WriteAllText($claim, $claims[$case]) }
    $destination = Join-Path $Root "out-$case"
    & $Exporter -FixtureRoot $Root -Destination $destination | Out-Null
    $files = @(Get-ChildItem -LiteralPath $destination -Filter '*.zip')
    if ($files.Count -ne 1) { throw "${case}: expected one support ZIP." }
    $archive = [IO.Compression.ZipFile]::OpenRead($files[0].FullName)
    try {
      $names = @($archive.Entries.FullName)
      $difference = Compare-Object (@($expected.Keys) + 'SUMMARY.md') $names -CaseSensitive
      if ($difference) { throw "${case}: ZIP entries differ: $($difference | ForEach-Object { $_.SideIndicator + $_.InputObject })" }
      foreach ($entry in $archive.Entries) {
        $reader = [IO.StreamReader]::new($entry.Open())
        try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
        if ($body -match "private-project|fixture|excluded|expired|$token|$lock") { throw "${case}: leak in $($entry.FullName)" }
        if ($entry.FullName -eq 'SUMMARY.md') {
          if ($body -notmatch 'Skipped unreadable product/logs/tray\.log\.txt' -or $body -notmatch 'Skipped link') { throw "${case}: summary notes missing." }
          if (($case -ne 'valid' -and $case -ne 'corrupt') -ne ($body -match 'No readable service token')) { throw "${case}: token note wrong." }
        } elseif ($entry.Name -like '*.summary.json') {
          $journal = $body | ConvertFrom-Json
          if ($journal.release -ne '2026.1' -or !$journal.unhandledMarker -or $journal.last20ModelOpenSeconds[0] -ne 1.25) { throw 'Journal signals missing.' }
        } elseif ($body -cne $expected[$entry.FullName]) { throw "${case}: unexpected content in $($entry.FullName): $body" }
      }
    } finally { $archive.Dispose() }
    "PASS ${case}: $($names.Count) entries"
  }
  [IO.Directory]::Delete((Join-Path $Root "$addins/2024"))
  Rename-Item -LiteralPath (Join-Path $Root 'roaming') 'roaming-moved'
  & $Exporter -FixtureRoot $Root -Destination (Join-Path $Root 'out-bare') | Out-Null
  $summary = Get-Content -LiteralPath (Get-ChildItem -LiteralPath (Join-Path $Root 'out-bare') -Filter '*.md').FullName -Raw
  if ($summary -notmatch 'No Revit add-in folder' -or $summary -match 'revit/addins\.txt') { throw 'bare: a missing add-in folder must only be noted.' }
  "PASS bare: no add-in folder"
} finally { $held.Dispose() }
$expected.Keys | Sort-Object
