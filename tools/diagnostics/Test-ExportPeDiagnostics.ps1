param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($Root)
if ([IO.Directory]::Exists($Root)) { throw 'Supply a new folder for the diagnostics fixture.' }
$product = Join-Path $Root 'local\Positive Energy\Pe.Tools'
$state = Join-Path $product 'state'
$destination = Join-Path $Root 'pass'
$exporter = Join-Path $PSScriptRoot 'Export-PeDiagnostics.ps1'
$context = 'synthetic-local-terminal-context-204A'
$serviceToken = 'synthetic-service-credential-14'
$fieldValue = 'synthetic-config-credential-936'
$providerKey = 'sk-proj-synthetic-only-abcdef0123456789'
$cliPassword = 'synthetic-command-line-secret-36'
$sqliteValue = 'synthetic-database-credential-36'
$secretPaths = @(
  'service\host.context', 'service\another.context', 'Agent\keys.json', 'Agent\providers.json',
  'host\aps-auth\anything', 'host\sample.pem', 't3-provider-homes\codex\auth.json',
  't3-provider-homes\claude\.credentials.json', 't3-provider-homes\test\credentials.json',
  't3-provider-homes\test\tokens.json', 't3-provider-homes\test\.env',
  'codex-endpoints\test\.ssh\anything', 't3-provider-homes\test\secrets\anything'
)
function Put([string]$path, [string]$text, [Text.Encoding]$encoding = [Text.Encoding]::UTF8) {
  New-Item -ItemType Directory -Path (Split-Path $path) -Force | Out-Null
  [IO.File]::WriteAllText($path, $text, $encoding)
}
$seeds = @($context,$serviceToken,$fieldValue,$providerKey,$cliPassword,$sqliteValue)
for ($i = 0; $i -lt $secretPaths.Count; $i++) {
  $secret = if ($i -eq 0) { $context } else { "named-store-synthetic-value-$i" }
  Put (Join-Path $state $secretPaths[$i]) $secret
  $seeds += $secret
}
Put (Join-Path $state 'service\host.json') (@{ port = 42671; pid = 0; lane = 'installed'; token = $serviceToken } | ConvertTo-Json)
Put (Join-Path $product 'logs\host.log.1') "safe rotated detail. $context $providerKey"
Put (Join-Path $product 'logs\host.log.2') "safe UTF-16 rotated detail. $serviceToken" ([Text.Encoding]::Unicode)
$aws = 'synthetic-aws-private-value'
$azure = 'synthetic-azure-account-value'
$github = 'ghp_FixtureOnly1234567890abcDEFghiJKLmno'
$openai = 'sk-FixtureOnly1234567890abcDEFghiJKLmno'
$jwt = 'eyJmaXh0dXJlIjp0cnVlfQ.eyJzdWIiOiJmaXh0dXJlIn0.SyntheticSignature123'
$basic = 'fixture-user:fixture-password'
$cookie = 'fixture-cookie-one'
$otherCookie = 'fixture-cookie-two'
$entropy = '7yrb24M6TnZ1rjFZjwpXlYbyD05avChHUnDcCEjzP84'
$guid = '72cf9ef1-c4e7-46f7-907d-e55609296a32'
$hash = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'
$passwd = 'short-fixture-pass'
$fieldName = 'FixtureRosette2086AlphaVariable27Output'
$wrappedHead = 'sk-proj-Ab7Cd9'
$wrappedTail = 'F6xV8nG4sH2tJ0qK3wL5yM7u'
$prefixTail = 'a9T2qB6jF4mH1nR8vG3pS0xZ'
$embeddedPassword = 'fixture\"quoted'
$embedded = '{"event":"{\"password\":\"fixture\\\"quoted\",\"phase\":\"host-start\"}"}'
$safeFields = '{"fileKey":"archived-layout-catalog.yaml","tokenCount":37,"authStatus":"ready","authRequired":false}'
$seeds += @($aws,$azure,$github,$openai,$jwt,$basic,$cookie,$otherCookie,$entropy)
$seeds += @($passwd,$wrappedHead,$wrappedTail,$prefixTail,$embeddedPassword)
Put (Join-Path $product 'logs\host.log.3') @"
AWS_SECRET_ACCESS_KEY=$aws
AZURE_CONNECTION_STRING=DefaultEndpointsProtocol=https;AccountName=fixture;AccountKey=$azure;EndpointSuffix=core.windows.net
GitHub $github
API $openai
JWT $jwt
Download https://$basic@fixture.example/path
Cookie: SID=$cookie; mode=$otherCookie
passwd: $passwd
Wrapped example: $wrappedHead
    $wrappedTail
Prefix-only line: sk-proj-
    $prefixTail
Next event: observed
$safeFields
fileKey=layout.rvt tokenCount=18 authStatus=pending
$embedded
{"$fieldName":"keep this field"}
$entropy
correlation $guid sha256 $hash
"@
Put (Join-Path $state 'host\census.txt') "CommandLine: tool --password $cliPassword --version"
Put (Join-Path $Root 'user\.claude\settings.json') (@{ clientSecret = $fieldValue; detail = 'safe config detail' } | ConvertTo-Json)
Put (Join-Path $state 't3\userdata\settings.json') (@{ env = @(@{ name = 'MY_SETTING'; value = $fieldValue }) } | ConvertTo-Json -Depth 4)
$db = Join-Path $state 't3\userdata\statev2.sqlite'
$fixtureScript = Join-Path $Root 'database.py'
Put $fixtureScript @'
import sqlite3
import sys

with sqlite3.connect(sys.argv[1]) as db:
    db.execute("create table threads (title, password, body)")
    db.execute("insert into threads values (?, ?, ?)", ("fixture transcript", sys.argv[2], sys.argv[3]))
'@
& python $fixtureScript $db $sqliteValue $providerKey
if ($LASTEXITCODE -ne 0) { throw 'Could not seed SQLite fixture.' }
$request = '72cf9ef1-c4e7-46f7-907d-e55609296a32'
$update = Join-Path $Root "local\Pe.Revit.Sdk\sessions\receipts\_update\$request.1-1.started.json"
Put ($update + '.timings.json') (@{ requestId = $request } | ConvertTo-Json)
Put ($update + '.legs.jsonl') '{"name":"done","status":"ok"}'
Put ($update + '.msi.log') (('fixture log row' + [Environment]::NewLine) * 500 + "safe final log line $providerKey")
$export = @(& $exporter -FixtureRoot $Root -Destination $destination -MaxFullTextBytes 4096)
if (!($export -match '^DONE:')) { throw 'Fixture export did not publish.' }
$archive = Get-ChildItem -LiteralPath $destination -Filter '*.zip'
$expanded = Join-Path $Root 'expanded'
Expand-Archive -LiteralPath $archive.FullName -DestinationPath $expanded
foreach ($path in $secretPaths) {
  if (Test-Path -LiteralPath (Join-Path $expanded "state\$path")) { throw 'A named credential appeared in the archive.' }
}
foreach ($file in Get-ChildItem -LiteralPath $expanded -Recurse -File) {
  $content = [IO.File]::ReadAllText($file.FullName)
  foreach ($secret in $seeds) {
    if ($content.Contains($secret)) { throw 'A synthetic credential appeared in the archive.' }
  }
}
$serverScript = Join-Path $Root 'server.py'
$ready = Join-Path $Root 'server-ready.json'
Put $serverScript @'
import http.server
import json
import os
import sys

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"proof":"fixture host answered on its recorded port"}')

with http.server.HTTPServer(("127.0.0.1", 0), Handler) as host:
    with open(sys.argv[1], "w") as ready:
        json.dump({"port": host.server_port, "pid": os.getpid()}, ready)
    host.serve_forever()
'@
$server = Start-Process (Get-Command python).Source -ArgumentList ('"{0}" "{1}"' -f $serverScript, $ready) -WindowStyle Hidden -PassThru
try {
  $deadline = [datetime]::UtcNow.AddSeconds(20)
  while (!(Test-Path -LiteralPath $ready) -and [datetime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
  $address = Get-Content -LiteralPath $ready -Raw | ConvertFrom-Json
  Put (Join-Path $state 'service\host.json') (@{ port = $address.port; pid = $address.pid; lane = 'installed'; token = $serviceToken
    processStartUtc = (Get-Process -Id $address.pid).StartTime.ToUniversalTime().ToString('o') } | ConvertTo-Json)
  $live = Join-Path $Root 'live'
  $null = & $exporter -FixtureRoot $Root -Destination $live -MaxFullTextBytes 4096
  $expandedLive = Join-Path $Root 'expanded-live'
  Expand-Archive -LiteralPath (Get-ChildItem -LiteralPath $live -Filter '*.zip').FullName -DestinationPath $expandedLive
  if (!(Get-Content (Join-Path $expandedLive 'host-http\host-update-plan.json') -Raw).Contains('recorded port') -or
       (Test-Path (Join-Path $expandedLive 'state\t3\statev2.sqlite.jsonl')) -or
       !(Get-Content (Join-Path $expandedLive 'SUMMARY.md') -Raw).Contains('Host running. Database capture requires the host to be stopped.')) {
    throw 'The export did not read the recorded host port or did not respect live database custody.'
  }
} finally {
  if (!$server.HasExited) { Stop-Process -Id $server.Id }
}
foreach ($test in @(
  @{ path = 'product\logs\host.log.1'; text = 'safe rotated detail' },
  @{ path = 'product\logs\host.log.2'; text = 'safe UTF-16 rotated detail' },
  @{ path = 'product\logs\host.log.3'; text = 'AWS_SECRET_ACCESS_KEY=<redacted>' },
  @{ path = 'product\logs\host.log.3'; text = 'AccountName=fixture;AccountKey=<redacted>;EndpointSuffix=core.windows.net' },
  @{ path = 'product\logs\host.log.3'; text = 'https://<redacted>@fixture.example/path' },
  @{ path = 'product\logs\host.log.3'; text = "$fieldName" },
  @{ path = 'product\logs\host.log.3'; text = 'Wrapped example: <redacted>' },
  @{ path = 'product\logs\host.log.3'; text = 'Prefix-only line: <redacted>' },
  @{ path = 'product\logs\host.log.3'; text = 'Next event: observed' },
  @{ path = 'product\logs\host.log.3'; text = $safeFields },
  @{ path = 'product\logs\host.log.3'; text = 'fileKey=layout.rvt tokenCount=18 authStatus=pending' },
  @{ path = 'product\logs\host.log.3'; text = "correlation $guid sha256 $hash" },
  @{ path = 'user\claude-settings.json'; text = 'safe config detail' },
  @{ path = 'state\host\census.txt'; text = '--version' },
  @{ path = 'state\t3\statev2.sqlite.jsonl'; text = 'fixture transcript' },
  @{ path = "update-receipts\dir\$request.1-1.started.json.timings.json"; text = $request },
  @{ path = "installer\update\$request.1-1.started.json.msi.log.tail"; text = 'safe final log line' },
  @{ path = 'SUMMARY.md'; text = 'Setups last applied' }
)) {
  if (!([IO.File]::ReadAllText((Join-Path $expanded $test.path)).Contains($test.text))) {
    throw "Expected diagnostic evidence was missing from $($test.path)."
  }
}
$rotated = Join-Path $expanded 'product\logs\host.log.3'
$nested = ((Get-Content -LiteralPath $rotated | Where-Object { $_.StartsWith('{"event":') }) | ConvertFrom-Json).event | ConvertFrom-Json
if ($nested.password -ne '<redacted>' -or $nested.phase -ne 'host-start') {
  throw 'The escaped password mask changed a neighbouring event field.'
}
[IO.File]::WriteAllBytes((Join-Path $product 'logs\injected.bin'), [byte[]]@(0, 1, 0, 2) + [Text.Encoding]::ASCII.GetBytes($providerKey))
$refused = Join-Path $Root 'refused'
$output = [Collections.Generic.List[string]]::new()
$failed = $false
try { & $exporter -FixtureRoot $Root -Destination $refused | ForEach-Object { $output.Add($_) } }
catch { $failed = $_.Exception.Message -like 'Diagnostics privacy check found credential material*' }
if (!$failed -or ($output -match '^DONE:') -or (Test-Path -LiteralPath $refused)) {
  throw 'Publication did not fail closed after an intentional injection.'
}
. (Join-Path $PSScriptRoot 'Export-Privacy.ps1')
$planted = Join-Path $Root 'planted'
Put (Join-Path $planted 'host.context') 'fixture rejected by filename'
$plantedZip = Join-Path $Root 'planted.zip'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($planted, $plantedZip, 'Optimal', $false)
$failed = $false
try { Assert-CleanArchive $plantedZip }
catch { $failed = $_.Exception.Message -like 'Diagnostics privacy check found an excluded name*' }
if (!$failed) { throw 'The final check did not catch a planted excluded name.' }
$auditProbe = Join-Path $Root 'audit-probe'
$escapedField = '{"api\u004bey":"fixture-low-entropy-audit-only"}'
if ((Redact $escapedField) -ne $escapedField) { throw 'The independent auditor fixture must bypass the collection mask.' }
Put (Join-Path $auditProbe 'embedded.json') $escapedField
$auditZip = Join-Path $Root 'audit-probe.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($auditProbe, $auditZip, 'Optimal', $false)
$failed = $false
try { Assert-CleanArchive $auditZip }
catch { $failed = $_.Exception.Message -like 'Diagnostics privacy check found credential material*' }
if (!$failed) { throw 'The independent auditor missed an escaped credential field.' }
$wrapped = $wrappedHead + [Environment]::NewLine + '    ' + $wrappedTail
$escapedWrap = '{"text":"sk-pr\u006fj-Ab7Cd9\n    ' + $wrappedTail + '"}'
$wrappedEntropy = $entropy.Insert(20, [Environment]::NewLine + '    ') + '=='
$case = 0
foreach ($auditText in $wrapped, $escapedWrap, $wrappedEntropy) {
  Put (Join-Path $auditProbe 'embedded.json') $auditText
  $wrappedZip = Join-Path $Root "audit-wrapped-$case.zip"
  [IO.Compression.ZipFile]::CreateFromDirectory($auditProbe, $wrappedZip, 'Optimal', $false)
  $failed = $false
  try { Assert-CleanArchive $wrappedZip }
  catch { $failed = $_.Exception.Message -like 'Diagnostics privacy check found credential material*' }
  if (!$failed) { throw 'The independent auditor missed a wrapped secret.' }
  $case++
}
Write-Output "Passed credential exclusion, wrapped key masking, field preservation, independent ZIP audit, bounded logs, recorded host port, and offline SQLite. Evidence: $Root"
