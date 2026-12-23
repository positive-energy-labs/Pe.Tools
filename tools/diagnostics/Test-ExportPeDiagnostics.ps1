param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$Root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
if (Test-Path -LiteralPath $Root) { throw 'Supply a new directory for the synthetic fixture.' }
$local = Join-Path $Root 'local'
$product = Join-Path $local 'Positive Energy/Pe.Tools'
$destination = Join-Path $Root 'pass'

function Plant([string]$path, [string]$text) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
  [IO.File]::WriteAllText($path, $text)
}

$token = 'fixture.service+token'
Plant "$product/state/service/host.json" (@{ token = $token } | ConvertTo-Json)
Plant "$product/logs/host.log.txt" "ready $token Bearer fixture-bearer.123 sk-proj-fixture-key ghp_fixture123"
Plant "$product/logs/host.log.1.txt" 'previous boot task-123 autodesk-sign-in.ts'
Plant "$product/logs/revit.log.txt" 'document opened'
Plant "$product/logs/tray.log.txt" 'WebView2 started'
Plant "$product/state/PeaServer/userdata/logs/event-loop-stalls.ndjson" '{"delayMaxMs":5315}'
Plant "$local/Autodesk/Revit/Autodesk Revit 2026/Journals/journal.0123.txt" @"
' Release: 2026.1
' 1.250! 1:<FormOrAbandon::openFromModelPath private-project.rvt
fatal error
"@
foreach ($file in '.env','auth.json','tokens.json','host.context','host.log.pem','host.log.context',
    'secrets/host.log','aps-auth/host.log','host.log.bak','host-activity.log.txt','shot.png') {
  Plant "$product/logs/$file" 'excluded'
}
Plant "$product/state/service/host.context" 'excluded'
Plant "$product/state/aps-auth/tokens.json" 'excluded'
Plant "$product/state/PeaServer/userdata/logs/relay-client.log" 'excluded'
Plant "$product/logs/host.log.2.txt" 'expired'
[IO.File]::SetLastWriteTimeUtc("$product/logs/host.log.2.txt", [DateTime]::UtcNow.AddDays(-8))

& (Join-Path $PSScriptRoot 'Export-PeDiagnostics.ps1') -FixtureRoot $Root -Destination $destination
$files = @(Get-ChildItem -LiteralPath $destination -Filter '*.zip')
if ($files.Count -ne 1) { throw 'Expected one support ZIP.' }
$archive = [IO.Compression.ZipFile]::OpenRead($files[0].FullName)
try {
  $expected = @{
    'product/logs/host.log.txt' = 'ready <redacted> <redacted> <redacted> <redacted>'
    'product/logs/host.log.1.txt' = 'previous boot task-123 autodesk-sign-in.ts'
    'product/logs/revit.log.txt' = 'document opened'
    'product/logs/tray.log.txt' = 'WebView2 started'
    'state/PeaServer/userdata/logs/event-loop-stalls.ndjson' = '{"delayMaxMs":5315}'
    'revit/2026/journal.0123.summary.json' = $null
    'SUMMARY.md' = [IO.File]::ReadAllText([IO.Path]::ChangeExtension($files[0].FullName, 'SUMMARY.md'))
  }
  $names = @($archive.Entries.FullName)
  if (Compare-Object @($expected.Keys) $names -CaseSensitive) { throw "Unexpected ZIP contents: $names" }
  foreach ($entry in $archive.Entries) {
    $reader = [IO.StreamReader]::new($entry.Open())
    try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
    if ($body -match 'private-project|fixture|excluded|expired') { throw "Leak in $($entry.FullName)" }
    if ($entry.Name -like '*.summary.json') {
      $journal = $body | ConvertFrom-Json
      if ($journal.release -ne '2026.1' -or !$journal.unhandledMarker -or
          $journal.last20ModelOpenSeconds[0] -ne 1.25) { throw 'Journal signals missing.' }
    } elseif ($body -cne $expected[$entry.FullName]) { throw "Unexpected content in $($entry.FullName)" }
  }
  "PASS: $names"
} finally { $archive.Dispose() }
