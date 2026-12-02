param([Parameter(Mandatory)][string]$Root, [string]$BaselineExporter)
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
  $seed = if ($secretPaths[$i].EndsWith('.json')) { @{ token = $secret } | ConvertTo-Json } else { $secret }
  Put (Join-Path $state $secretPaths[$i]) $seed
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
$safeFields = '{"fileKey":"archived-layout-catalog.yaml","tokenCount":37,"authStatus":"awaiting-provider-handshake","authRequired":false}'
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
$storeKey = 'fixture-store-v9^K8p7'
$authKey = 'fixture-engine-W5$np3q'
$environmentKey = 'fixture-environment-Q7p:9v'
$gatewayKey = 'fixture-gateway-G73$r2'
Put (Join-Path $state 'keys.json') (@{ 'openai.api-key' = $storeKey } | ConvertTo-Json)
Put (Join-Path $Root 'user\.codex\auth.json') (@{ tokens = @{ refresh_token = $authKey } } | ConvertTo-Json -Depth 4)
Put (Join-Path $Root 'engine-environment.json') (@{ ANTHROPIC_API_KEY = $environmentKey } | ConvertTo-Json)
Put (Join-Path $state 'agent-inference.json') (@{ gatewayToken = $gatewayKey; gateway = 'https://fixture.example' } | ConvertTo-Json)
function Encoded([string]$value) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)) }
function Wrap([string]$value) { [regex]::Replace($value, '.{20}(?=.)', ('$0' + [Environment]::NewLine + '    ')) }
$quotedKey = 'fixture\quote"known'
Put (Join-Path $state 'Agent\keys.json') (@{ 'anthropic.api-key' = $quotedKey; token = $context } | ConvertTo-Json)
$jsonEscaped = (ConvertTo-Json -InputObject $quotedKey).Trim('"')
$unicode = -join ($storeKey.ToCharArray() | ForEach-Object { '\u{0:x4}' -f [int]$_ })
$percent = -join ($environmentKey.ToCharArray() | ForEach-Object { '%{0:X2}' -f [int]$_ })
$escapedSplit = $storeKey.Insert(6, '\n\t')
$gap = [Environment]::NewLine + '    '
$threeLines = $authKey.Insert(12, $gap).Insert(6, $gap)
$basicAuth = Encoded ('fixture-user:' + $gatewayKey)
$blob = Encoded (@{ payload = $authKey } | ConvertTo-Json -Compress)
$shortTailBlob = Encoded (('x' * ((16 - $storeKey.Length % 15) % 15)) + $storeKey)
$png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBmQAAAAASUVORK5CYII='
$wrapLog = @"
raw $storeKey
escaped "$jsonEscaped"
unicode "$unicode"
split "$escapedSplit"
GET https://fixture.example/?access=$percent
Authorization:
    Bearer $environmentKey
Authorization: Basic
    $basicAuth
blob: $(Wrap $blob)
short-tail blob: $(Wrap $shortTailBlob)
key $threeLines | finished
thumbnail: $(Wrap $png)
after thumbnail
encoded unknown: https://fixture.example/?hint=%73k-proj-AbCdEfGh12345678
Authorization:
    Bearer folded-unknown-fixture-24
wrapped unknown: sk-proj-Ab8Nz6
    xF0rM4
    gT1bP9 | finished unknown
"@
foreach ($offset in 0..2) {
  $variant = Encoded (('x' * $offset) + $storeKey + ' suffix')
  $seeds += $variant
  $wrapLog += $gap.TrimEnd() + [Environment]::NewLine + ('align{0}: {1}' -f $offset, $variant)
}
Put (Join-Path $product 'logs\host.log.4') $wrapLog
$seeds += @($storeKey,$authKey,$environmentKey,$gatewayKey,$quotedKey,$jsonEscaped,$unicode,$percent,$basicAuth,
  $png.Substring(0,20),$escapedSplit,'AbCdEfGh12345678','folded-unknown-fixture-24','sk-proj-Ab8Nz6','xF0rM4','gT1bP9')
$seeds += @((Wrap $blob) -split '\s+' | Where-Object Length -ge 10)
$seeds += @((Wrap $shortTailBlob) -split '\s+' | Where-Object Length -ge 10)
$binary = Join-Path $product 'logs\attachment.bin'
[IO.File]::WriteAllBytes($binary, [byte[]](@(0,1,0) + [Text.Encoding]::Unicode.GetBytes($authKey) + @(0,2)))
$inner = Join-Path $Root 'attachment-input'
Put (Join-Path $inner 'fixture.txt') ('opaque token follows: ' + (Wrap $blob))
Put (Join-Path $inner 'host.context') $context
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($inner, (Join-Path $product 'logs\attachment.zip'), 'Optimal', $false)
Put (Join-Path $state 'host\census.txt') "CommandLine: tool --password $cliPassword --version"
$probes = @{}
foreach ($label in 't3-key','t3-json','t3-delivery','aps-client','aps-token','aps-refresh','claude-settings','claude-home',
    'claude-env-home','codex-env','codex-inline-env','codex-dotted-env','codex-multiline-env','codex-home','codex-shadow','codex-env-home','relative-codex',
    'claude-oauth','cutoff','username','stderr','cookie-db','firm-home','explicit-engine','managed-claude','codex-headers','codex-root-env','claude-headers','claude-mcp-env','pea-headers','pea-env','custom-bearer','github','gitlab') {
  $probes[$label] = [Guid]::NewGuid().ToString('N')
}
Put (Join-Path $state 't3\userdata\secrets\api.bin') $probes['t3-key']
$signingBytes = [Guid]::NewGuid().ToByteArray()
$probes['t3-signing'] = [Convert]::ToBase64String($signingBytes).TrimEnd('=').Replace('+','-').Replace('/','_')
[IO.File]::WriteAllBytes((Join-Path $state 't3\userdata\secrets\session-signing-key.bin'), $signingBytes)
Put (Join-Path $state 't3\userdata\secrets\sign-in.bin') (@{ delegated = $probes['t3-json'] } | ConvertTo-Json)
Put (Join-Path $state 't3\userdata\secrets\requests\secret.txt') $probes['t3-delivery']
Put (Join-Path $state 'aps-auth\credentials.json') (@{ ApsWebClientSecret1 = $probes['aps-client'] } | ConvertTo-Json)
Add-Type -AssemblyName System.Security
$protected = [Security.Cryptography.ProtectedData]::Protect(
  [Text.Encoding]::UTF8.GetBytes((@{ accessToken = $probes['aps-token']; refreshToken = $probes['aps-refresh'] } | ConvertTo-Json)),
  $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
Put (Join-Path $state 'aps-auth\tokens.json') (@{ entries = @(@{ key = 'fixture'; protectedPayload = [Convert]::ToBase64String($protected) }) } | ConvertTo-Json -Depth 4)
Put (Join-Path $Root 'user\.claude\settings.json') (@{
  env = @{ CUSTOM_VALUE = $probes['claude-settings'] }; clientSecret = $fieldValue; detail = 'safe config detail'
  defaultMode = 'plan'; enabled = $true; maxAttempts = 3; note = 719284653112
  mcpServers = @{ remote = @{ headers = @{ 'X-Tenant' = $probes['claude-headers'] }; env = @{ CUSTOM = $probes['claude-mcp-env'] } } }
} | ConvertTo-Json -Depth 8)
Put (Join-Path $Root 'user\configured-claude\.credentials.json') (@{ accessToken = $probes['claude-home'] } | ConvertTo-Json)
$claudeEnvironmentHome = Join-Path $Root 'user\environment-claude'
Put (Join-Path $claudeEnvironmentHome 'settings.json') (@{ env = @{ ANOTHER_CUSTOM_VALUE = $probes['claude-env-home'] } } | ConvertTo-Json)
Put (Join-Path $state 't3\userdata\secrets\provider-env-aW5oZXJpdGVk-Q0xBVURFX0NPTkZJR19ESVI.bin') '~/environment-claude' ([Text.UTF8Encoding]::new($false))
Put (Join-Path $Root 'user\configured-codex\auth.json') (@{ refresh_token = $probes['codex-home'] } | ConvertTo-Json)
Put (Join-Path $Root 'user\shadow-codex\auth.json') (@{ refresh_token = $probes['codex-shadow'] } | ConvertTo-Json)
Put (Join-Path $Root 'user\environment-codex\auth.json') (@{ refresh_token = $probes['codex-env-home'] } | ConvertTo-Json)
Put (Join-Path $state 'relative-codex\auth.json') (@{ refresh_token = $probes['relative-codex'] } | ConvertTo-Json)
$dottedValue = -join ($probes['codex-dotted-env'].ToCharArray() | ForEach-Object { '\U{0:X8}' -f [int]$_ })
$multilineValue = $probes['codex-multiline-env']
Put (Join-Path $Root 'user\.codex\config.toml') @"
approval_policy = "on-request"
example_array = [
  2.75,
  "example",
]
mcp_servers = { remote = { env = { CUSTOM = "$($probes['codex-root-env'])" }, http_headers = { "X-Tenant" = "$($probes['codex-headers'])" }, bearer_token_env_var = "SYNTHETIC_MCP_BEARER" } }
mcp_servers."direct".env.CUSTOM = "$dottedValue"
[mcp_servers.inline]
env = { customInline = "$($probes['codex-inline-env'])" }
[mcp_servers.standard.env]
customHeader = "$($probes['codex-env'])"
customMulti = """
$($multilineValue.Substring(0,12))\
  $($multilineValue.Substring(12))"""
"@
$environment = @{
  ANTHROPIC_API_KEY = $environmentKey; CLAUDE_CODE_OAUTH_TOKEN = $probes['claude-oauth']
  GITHUB_TOKEN = $probes.github; GITLAB_TOKEN = $probes.gitlab; SYNTHETIC_MCP_BEARER = $probes['custom-bearer']
}
Put (Join-Path $Root 'engine-environment.json') (ConvertTo-Json -InputObject @(
  $environment.GetEnumerator() | ForEach-Object { @{ name = $_.Key; value = $_.Value } }
))
Put (Join-Path $state 't3\userdata\settings.json') (@{
  env = @(@{ name = 'MY_SETTING'; value = $fieldValue })
  providerInstances = @{
    claude = @{ driver = 'claudeAgent'; config = @{ homePath = '~/configured-claude' } }
    inherited = @{ driver = 'claudeAgent'; config = @{}; environment = @(@{ name = 'CLAUDE_CONFIG_DIR'; value = ''; sensitive = $true; valueRedacted = $true }) }
    codex = @{ driver = 'codex'; config = @{ homePath = '~/configured-codex'; shadowHomePath = '~/shadow-codex' } }
    codexEnv = @{ driver = 'codex'; config = @{}; environment = @(@{ name = 'CODEX_HOME'; value = '~/environment-codex' }) }
    relative = @{ driver = 'codex'; config = @{ homePath = '..\..\state\relative-codex' } }
    excluded = @{ driver = 'codex'; config = @{ homePath = '~/external-codex' } }
  }
} | ConvertTo-Json -Depth 8)
$firm = Join-Path $Root 'selected-firm'
$explicit = Join-Path $Root 'external-engine'
$managed = Join-Path $Root 'program-data\ClaudeCode\managed-settings.json'
$peaClaude = Join-Path $state 't3-provider-homes\claude'
$peaArgument = [Guid]::NewGuid().ToString('N')
Put (Join-Path $firm 'keys.json') (@{ custom = $probes['firm-home'] } | ConvertTo-Json)
Put (Join-Path $explicit 'auth.json') (@{ access_token = $probes['explicit-engine'] } | ConvertTo-Json)
Put $managed (@{ env = @{ CUSTOM = $probes['managed-claude'] } } | ConvertTo-Json)
Put (Join-Path $peaClaude 'pea-mcp.json') (@{ mcpServers = @{ pea = @{
  headers = @{ 'X-Tenant' = $probes['pea-headers'] }; env = @{ CUSTOM = $probes['pea-env'] }; args = @($peaArgument)
} } } | ConvertTo-Json -Depth 8)
Put (Join-Path $state 'homes.json') (@{ firm = $firm } | ConvertTo-Json)
Put (Join-Path $state 'diagnostics-homes.json') (@{
  schemaVersion = 1; firm = $firm
  codex = @($explicit, (Join-Path $Root 'user\.codex'), (Join-Path $Root 'user\configured-codex'),
    (Join-Path $Root 'user\shadow-codex'), (Join-Path $Root 'user\environment-codex'),
    (Join-Path $state 'relative-codex'), (Join-Path $Root 'user\external-codex'), (Join-Path $state 't3-provider-homes\codex'))
  claude = @($peaClaude, (Join-Path $Root 'user\.claude'), (Join-Path $Root 'user\configured-claude'), $claudeEnvironmentHome)
  claudeConfigFiles = @($managed)
} | ConvertTo-Json -Depth 8)
$outside = $Root + '-outside'
Put (Join-Path $outside 'auth.json') 'Deliberately malformed. A credential read would abort the export.'
$junction = Join-Path $Root 'user\external-codex'
New-Item -ItemType Junction -Path $junction -Target $outside | Out-Null
$knownKeyPath = Join-Path $state 'keys.json'
$short = 'xqz'
$lowEntropy = 'aaaaaaaaaabaaaaaa'
$marker = '<redacted>'
$guaranteed = @($probes.Values)
Put $knownKeyPath (@{ 'openai.api-key' = $storeKey; testOutput = $probes.username; exception = $probes.stderr
  cutoff = $probes.cutoff; short = $short; low = $lowEntropy; marker = $marker } | ConvertTo-Json)
$foldedBlob = (Encoded ('abc' + $probes['t3-key'] + [char]1)).TrimEnd('=').Replace('+','-').Replace('/','_')
$encodedUrl = (Encoded ('prefix:' + $probes['aps-token'] + '/~?')).TrimEnd('=').Replace('+','-').Replace('/','_')
$folded = [regex]::Replace($foldedBlob, '.{10}(?=.)', ('$0' + " `t"))
$shortEncoded = (Encoded $short).TrimEnd('=').Replace('+','-').Replace('/','_')
$plainProbes = (($probes.Keys | Where-Object { $_ -ne 'cookie-db' } | ForEach-Object { "[$_] $($probes[$_])" }) -join "`r`n")
Put (Join-Path $product ('logs\host-' + $probes.username + '.log')) @"
Inventory values:
! $plainProbes
Horizontal folding: $folded | folded complete.
URL-safe unpadded: $encodedUrl
password: $short
password=26981374
tokenCount=26981374
token: $lowEntropy
markers are normal: $marker
ordinary detail $short and $shortEncoded stays.
"@
$cutoff = $probes.cutoff
Put (Join-Path $product 'logs\host.tail.log') (
  ('early log line!' + "`r`n") * 100 +
  $cutoff.Substring(0, 12) + "`r`n" + $cutoff.Substring(12, 10) + "`r`n" + $cutoff.Substring(22) + "`r`n" +
  ('fresh log row!' + "`r`n") * 61 + "cutoff tail survived."
)
$browser = Join-Path $state 'browser\fixture-session'
Put (Join-Path $browser 'session.json') '{"status":"active","token":"fake session token"}'
Put (Join-Path $browser 'lifecycle-timeline.jsonl') '{"phase":"ready"}'
Put (Join-Path $browser 'worker-error.txt') 'safe worker detail'
Put (Join-Path $browser 'profile\Default\Network\host.log') 'profile diagnostic-looking file is excluded'
Put (Join-Path $state 'new-state-folder\host.log') 'an unlisted state folder is excluded'
Put (Join-Path $product 'logs\misc.json') 'a non-log is excluded'
$db = Join-Path $browser 'profile\Default\Network\Cookies'
$fixtureScript = Join-Path $Root 'database.py'
Put $fixtureScript @'
import sqlite3
import sys

with sqlite3.connect(sys.argv[1]) as db:
    db.execute("create table cookies (value)")
    db.execute("insert into cookies values (?)", (sys.argv[2],))
'@
& python $fixtureScript $db $probes['cookie-db']
if ($LASTEXITCODE -ne 0) { throw 'Could not seed SQLite fixture.' }
$imageName = ('a' * 64) + '.png'
$capturePath = Join-Path $state ("captures\blobs\" + $imageName)
Put $capturePath ''
[IO.File]::WriteAllBytes($capturePath, [Convert]::FromBase64String($png))
[IO.File]::WriteAllBytes((Join-Path $browser 'screen.png'), [Convert]::FromBase64String($png))
[IO.File]::WriteAllBytes((Join-Path $browser 'profile\Default\Network\screen.png'), [Convert]::FromBase64String($png))
Put (Join-Path $state 'install.json') '{"status":"ok"}'
$request = '72cf9ef1-c4e7-46f7-907d-e55609296a32'
$update = Join-Path $Root "local\Pe.Revit.Sdk\sessions\receipts\_update\$request.1-1.started.json"
Put ($update + '.timings.json') (@{ requestId = $request } | ConvertTo-Json)
Put ($update + '.legs.jsonl') '{"name":"done","status":"ok"}'
Put ($update + '.msi.log') (('fixture log row' + [Environment]::NewLine) * 1000 + "safe final log line $providerKey")
$previousUserName = $env:USERNAME
try {
  $env:USERNAME = $probes.username
  $export = @(& $exporter -FixtureRoot $Root -Destination $destination -MaxFullTextBytes 8192 *>&1)
} finally { $env:USERNAME = $previousUserName; [IO.Directory]::Delete($junction) }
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
  @{ path = 'product\logs\host.log.4'; text = 'key <redacted> | finished' },
  @{ path = 'product\logs\host.log.4'; text = 'thumbnail: <redacted>' },
  @{ path = 'product\logs\host.log.4'; text = 'after thumbnail' },
  @{ path = '_export-log.txt'; text = 'Privacy check repaired a pattern miss' },
  @{ path = 'product\logs\host.log.3'; text = "correlation $guid sha256 $hash" },
  @{ path = "update-receipts\dir\$request.1-1.started.json.timings.json"; text = $request },
  @{ path = "installer\update\$request.1-1.started.json.msi.log.tail"; text = 'safe final log line' },
  @{ path = 'state\browser\fixture-session\worker-error.txt'; text = 'safe worker detail' },
  @{ path = 'state\browser\fixture-session\lifecycle-timeline.jsonl'; text = 'ready' }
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
. (Join-Path $PSScriptRoot 'Export-Privacy.ps1')
. (Join-Path $PSScriptRoot 'Export-KnownSecrets.ps1')
$MaxBinaryBytes = 250MB
Import-DiagnosticSecrets $state (Join-Path $Root 'user') (Read-DiagnosticHomes $state $Root) $Root
$published = Get-ChildItem -LiteralPath $destination -Filter '*.zip'
function Assert-NoCredentialWindow([string]$text, [string[]]$values, [string]$context = 'output') {
  for ($index = 0; $index -lt $values.Count; $index++) {
    $value = $values[$index]
    for ($i = 0; $i -le $value.Length - 8; $i++) {
      if ($text.Contains($value.Substring($i,8))) { throw "A credential fragment escaped in $context (fixture value $index)." }
    }
  }
}
function Assert-ArchiveWindows([IO.Compression.ZipArchive]$zip, [string[]]$values) {
  foreach ($entry in $zip.Entries) {
    Assert-NoCredentialWindow $entry.FullName $values 'a ZIP entry name'
    $stream = $entry.Open()
    $bytes = [IO.MemoryStream]::new()
    try {
      $stream.CopyTo($bytes)
      $bytes.Position = 0
      if ($entry.Name -like '*.zip') {
        $nested = [IO.Compression.ZipArchive]::new($bytes)
        try { Assert-ArchiveWindows $nested $values } finally { $nested.Dispose() }
      } else {
        Assert-NoCredentialWindow ([Text.Encoding]::UTF8.GetString($bytes.ToArray())) $values ('ZIP entry ' + $entry.Name)
      }
    } finally { $bytes.Dispose(); $stream.Dispose() }
  }
}
$windows = $guaranteed + @($foldedBlob, $encodedUrl, $folded, '719284653112', $peaArgument)
Assert-NoCredentialWindow ($export -join [Environment]::NewLine) $windows
foreach ($item in Get-ChildItem -LiteralPath $destination) { Assert-NoCredentialWindow $item.Name $windows }
$publishedZip = [IO.Compression.ZipFile]::OpenRead($published.FullName)
try {
  $allowed = @(
    '^(?:SUMMARY\.md|_export-log\.txt)$',
    '^product/logs/host(?:[-.][\w.-]+)?\.log(?:\.\d+)?(?:\.tail)?$',
    '^state/(?:install\.json|browser/fixture-session/(?:session\.json|worker-error\.txt|lifecycle-timeline\.jsonl|screen\.png)|captures/blobs/[a-f0-9]{64}\.png)$',
    '^(?:update-receipts/dir/[a-f0-9.-]+\.started\.json\.(?:legs\.jsonl|timings\.json)|installer/update/[a-f0-9.-]+\.started\.json\.msi\.log\.tail)$',
    '^config/\d{3}-(?:settings\.json|managed-settings\.json|config\.toml|pea-mcp\.json)\.summary\.json$'
  ) -join '|'
  foreach ($entry in $publishedZip.Entries) {
    if (($entry.FullName -replace '\\','/') -notmatch $allowed) { throw 'The ZIP contained an entry outside the fixture evidence allowlist.' }
  }
  Assert-ArchiveWindows $publishedZip $windows
} finally { $publishedZip.Dispose() }
$safeLog = [IO.File]::ReadAllText((Join-Path $expanded 'product\logs\host-_redacted_.log'))
if ($safeLog -notmatch [regex]::Escape("ordinary detail $short and $shortEncoded stays.") -or
    $safeLog -notmatch 'password: <redacted>' -or $safeLog -notmatch 'password=<redacted>' -or
    $safeLog -notmatch 'tokenCount=26981374' -or $safeLog -notmatch 'token: <redacted>' -or
    $safeLog -notmatch '\| folded complete\.' -or $safeLog -match $lowEntropy) {
  throw 'The short-value or numeric field fixture failed.'
}
if (!($export -match 'Refused a credential source outside the exported home') -or
    !($export -match 'Skipped a short or low-entropy value from Pea keys')) { throw 'The fixture did not see both credential inventory notices.' }

$configFiles = Get-ChildItem -LiteralPath (Join-Path $expanded 'config') -File
$shapes = @($configFiles | ForEach-Object {
  $document = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json
  foreach ($row in $document) { $row }
})
$claudeShape = $shapes | Where-Object { $_.fields.detail } | Select-Object -First 1
if ($claudeShape.fields.detail.type -ne 'string' -or $null -ne $claudeShape.fields.detail.value -or
    $claudeShape.fields.defaultMode.value -ne 'plan' -or $claudeShape.fields.enabled.type -ne 'boolean' -or
    $claudeShape.fields.maxAttempts.type -ne 'number' -or $claudeShape.fields.note.type -ne 'number' -or
    $null -ne $claudeShape.fields.note.value -or $null -ne $claudeShape.fields.enabled.value) {
  throw 'The Claude configuration structure did not preserve types without scalar values.'
}
$toml = $shapes | Where-Object { $_.path -and ($_.path -join '.') -eq 'approval_policy' } | Select-Object -First 1
if ($toml.shape.value -ne 'on-request' -or
    !($shapes | Where-Object { ($_.path -join '.') -eq 'example_array' -and $_.shape.length -eq 2 -and $_.shape.items[0].type -eq 'number' }) -or
    !($shapes | Where-Object { ($_.path -join '.') -eq 'mcp_servers.standard.env.customHeader' -and $_.shape.type -eq 'string' })) {
  throw 'The Codex configuration structure did not preserve safe detail.'
}
if (!($configFiles.Name -like '*-pea-mcp.json.summary.json') -or
    !(Test-Path -LiteralPath (Join-Path $expanded "state\captures\blobs\$imageName")) -or
    !(Test-Path -LiteralPath (Join-Path $expanded 'state\browser\fixture-session\screen.png'))) {
  throw 'The generated MCP structure or PNG capture was missing.'
}
$cutoffDestination = Join-Path $Root 'cutoff'
$cutoffOutput = @(& $exporter -FixtureRoot $Root -Destination $cutoffDestination -MaxFileBytes 1024 *>&1)
$cutZip = [IO.Compression.ZipFile]::OpenRead((Get-ChildItem -LiteralPath $cutoffDestination -Filter '*.zip').FullName)
try {
  Assert-ArchiveWindows $cutZip $windows
  $tailEntry = $cutZip.Entries | Where-Object { $_.FullName -match '^product[/\\]logs[/\\]host\.tail\.log\.tail$' } | Select-Object -First 1
  if (!$tailEntry) { throw 'The export did not truncate the cutoff fixture.' }
  $reader = [IO.StreamReader]::new($tailEntry.Open())
  try {
    if (!$reader.ReadToEnd().Contains('cutoff tail survived.')) { throw 'The cutoff fixture lost its newest safe line.' }
  } finally { $reader.Dispose() }
} finally { $cutZip.Dispose() }
Assert-NoCredentialWindow ($cutoffOutput -join [Environment]::NewLine) $windows

function Invoke-FailureFixture([string]$file, [string]$expected, [string]$probeName) {
  $stdout = Join-Path $Root "$probeName.stdout.txt"
  $stderr = Join-Path $Root "$probeName.stderr.txt"
  $process = Start-Process powershell.exe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $file) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -Wait -PassThru
  $out = [IO.File]::ReadAllText($stdout)
  $err = [IO.File]::ReadAllText($stderr)
  Assert-NoCredentialWindow ($out + $err) $windows
  if ($process.ExitCode -ne 1 -or $err -notmatch $expected -or $out -match 'DONE:' -or $err -match 'FullyQualifiedErrorId|CategoryInfo') {
    throw "The $probeName failure did not emit plain sanitized stderr and exit 1."
  }
}

# The literal invocation line itself contains a known value, which PowerShell error formatting used to print.
$caller = Join-Path $Root 'copy-caller.ps1'
Put $caller @"
function Copy-Item {
  param([string]`$LiteralPath, [string]`$Destination, [switch]`$Force, [string]`$ErrorAction)
  Write-Error 'Synthetic provider notice $($probes.stderr)' -ErrorAction Continue
  throw ('Synthetic publication failure $($probes.stderr)')
}
`$e = '$exporter'
`$r = '$Root'
& `$e -Destination 'copy-$($probes.stderr)' -FixtureRoot `$r
exit `$LASTEXITCODE
"@
Invoke-FailureFixture $caller 'Synthetic publication failure <redacted>' 'copy-error'
if ($BaselineExporter) {
  $baseline = [IO.Path]::GetFullPath($BaselineExporter)
  $oldDestination = Join-Path $Root 'baseline'
  $oldArgs = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -FixtureRoot "{1}" -Destination "{2}" -MaxFullTextBytes 8192' -f $baseline, $Root, $oldDestination
  $oldStreams = @{
    RedirectStandardOutput = Join-Path $Root 'baseline-export.stdout.txt'
    RedirectStandardError = Join-Path $Root 'baseline-export.stderr.txt'
  }
  $oldExport = Start-Process powershell.exe -ArgumentList $oldArgs -WindowStyle Hidden -Wait -PassThru @oldStreams
  if ($oldExport.ExitCode -ne 0) { throw 'The baseline could not publish the synthetic export.' }
  $oldExpanded = Join-Path $Root 'baseline-expanded'
  Expand-Archive -LiteralPath (Get-ChildItem -LiteralPath $oldDestination -Filter '*.zip').FullName -DestinationPath $oldExpanded
  $oldLog = [IO.File]::ReadAllText((Join-Path $oldExpanded 'product\logs\host-_redacted_.log'))
  foreach ($label in 'aps-client','codex-headers','codex-root-env','claude-headers','claude-mcp-env',
      'pea-headers','pea-env','firm-home','explicit-engine','managed-claude','custom-bearer','github','gitlab') {
    if (!$oldLog.Contains($probes[$label])) { throw "The baseline did not reproduce the $label log leak." }
  }
  if (!$oldLog.Contains('password=26981374')) { throw 'The baseline did not reproduce the numeric password leak.' }
  $oldCookies = Join-Path $oldExpanded 'state\browser\fixture-session\profile\Default\Network\Cookies'
  if (!(Test-Path -LiteralPath $oldCookies) -or
      !([Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($oldCookies)).Contains($probes['cookie-db']))) {
    throw 'The baseline did not copy the synthetic cookie database.'
  }
  $oldSettings = [IO.File]::ReadAllText((Join-Path $oldExpanded 'user\claude-settings.json'))
  $oldMcp = [IO.File]::ReadAllText((Join-Path $oldExpanded 'state\t3-provider-homes\claude\pea-mcp.json'))
  if (!$oldSettings.Contains('719284653112') -or !$oldMcp.Contains($peaArgument)) {
    throw 'The baseline did not reproduce both configuration leaks.'
  }
  $oldCaller = Join-Path $Root 'baseline-caller.ps1'
  Put $oldCaller ([IO.File]::ReadAllText($caller).Replace($exporter, $baseline))
  $oldStdout = Join-Path $Root 'baseline.stdout.txt'
  $oldStderr = Join-Path $Root 'baseline.stderr.txt'
  $null = Start-Process powershell.exe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $oldCaller) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $oldStdout -RedirectStandardError $oldStderr -Wait -PassThru
  if (!([IO.File]::ReadAllText($oldStderr).Contains($probes.stderr))) { throw 'The baseline did not reproduce the stderr invocation leak.' }
  Write-Output 'The baseline reproduced the browser profile, APS, MCP, home, environment, numeric, and stderr leaks.'
}
Put (Join-Path $Root 'engine-environment.json') ('{ "bad": "' + $probes.stderr)
$caller = Join-Path $Root 'parser-caller.ps1'
Put $caller "& '$exporter' -FixtureRoot '$Root' -Destination '$Root\parser-failure'`nexit `$LASTEXITCODE"
Invoke-FailureFixture $caller 'Could not read the engine environment fixture credential source as JSON' 'parser-error'
Assert-CleanArchive $published.FullName

$probe = Join-Path $Root 'audit-probe'
$miss = Join-Path $probe 'fixture.txt'
Put $miss (Wrap $blob)
$bad = Join-Path $Root 'audit-known.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($probe, $bad, 'Optimal', $false)
$blocked = $false
try { Assert-CleanArchive $bad }
catch { $blocked = $_.Exception.Message -like 'Diagnostics privacy check found credential material*' }
if (!$blocked) { throw 'The final audit missed a planted known value in a wrapped base64 payload.' }
Put $miss ("horizontally folded: $folded")
$badFolded = Join-Path $Root 'audit-known-horizontal.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($probe, $badFolded, 'Optimal', $false)
$blocked = $false
try { Assert-CleanArchive $badFolded }
catch { $blocked = $_.Exception.Message -like 'Diagnostics privacy check found credential material*' }
if (!$blocked) { throw 'The final audit missed a planted known value folded with spaces and tabs.' }
Put $miss 'unrecognized pattern only: sk-proj-UnknownSynthetic1234567890'
$unknown = Join-Path $Root 'audit-pattern-only.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($probe, $unknown, 'Optimal', $false)
Assert-CleanArchive $unknown
Write-Output "Published ZIP and console passed credential inventory, folded encodings, cutoff, names, junction, error, thumbnail, and must-survive fixtures. Evidence: $Root"
