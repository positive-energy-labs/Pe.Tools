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
    'claude-oauth','cutoff','username','stderr','cookie-db','firm-home','explicit-engine','managed-claude','codex-headers','codex-root-env','claude-headers','claude-mcp-env','pea-headers','pea-env','custom-bearer','github','gitlab',
    'codex-provider-bearer','codex-provider-env','codex-provider-header','codex-provider-env-header','codex-opaque-gateway-header','claude-header-auth','claude-header-key') {
  $probes[$label] = [Guid]::NewGuid().ToString('N')
}
Put (Join-Path $state 'PeaServer\userdata\secrets\api.bin') $probes['t3-key']
$signingBytes = [Guid]::NewGuid().ToByteArray()
$probes['t3-signing'] = [Convert]::ToBase64String($signingBytes).TrimEnd('=').Replace('+','-').Replace('/','_')
[IO.File]::WriteAllBytes((Join-Path $state 'PeaServer\userdata\secrets\session-signing-key.bin'), $signingBytes)
Put (Join-Path $state 'PeaServer\userdata\secrets\sign-in.bin') (@{ delegated = $probes['t3-json'] } | ConvertTo-Json)
Put (Join-Path $state 'PeaServer\userdata\secrets\requests\secret.txt') $probes['t3-delivery']
Put (Join-Path $state 'aps-auth\credentials.json') (@{ ApsWebClientSecret1 = $probes['aps-client'] } | ConvertTo-Json)
Add-Type -AssemblyName System.Security
$protected = [Security.Cryptography.ProtectedData]::Protect(
  [Text.Encoding]::UTF8.GetBytes((@{ accessToken = $probes['aps-token']; refreshToken = $probes['aps-refresh'] } | ConvertTo-Json)),
  $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
Put (Join-Path $state 'aps-auth\tokens.json') (@{ entries = @(@{ key = 'fixture'; protectedPayload = [Convert]::ToBase64String($protected) }) } | ConvertTo-Json -Depth 4)
$summaryNumber = 613518729406
Put (Join-Path $Root 'user\.claude\settings.json') (@{
  clientSecret = $fieldValue; detail = 'safe config detail'
  permissions = @{ defaultMode = 'plan'; allow = @(@{ privateArrayKey = 'private'; defaultMode = 'on-request' }) }
  env = @{
    ANTHROPIC_API_KEY = $probes['claude-settings']; defaultMode = 'on-request'; NODE_ENV = 'production'
    ANTHROPIC_CUSTOM_HEADERS = "Authorization: Bearer $($probes['claude-header-auth'])`r`nx-api-key: $($probes['claude-header-key'])`r`nX-Mode: production"
  }
  privateObjectKey = @{ defaultMode = 'on-request' }; enabled = $true; maxAttempts = 3; note = $summaryNumber
  mcpServers = @{ remote = @{ headers = @{ 'X-Tenant-Token' = $probes['claude-headers'] }; env = @{ CUSTOM_TOKEN = $probes['claude-mcp-env'] } } }
} | ConvertTo-Json -Depth 8)
Put (Join-Path $Root 'user\configured-claude\.credentials.json') (@{ accessToken = $probes['claude-home'] } | ConvertTo-Json)
$claudeEnvironmentHome = Join-Path $Root 'user\environment-claude'
Put (Join-Path $claudeEnvironmentHome 'settings.json') (@{ env = @{ ANOTHER_CUSTOM_TOKEN = $probes['claude-env-home'] } } | ConvertTo-Json)
Put (Join-Path $state 'PeaServer\userdata\secrets\provider-env-aW5oZXJpdGVk-Q0xBVURFX0NPTkZJR19ESVI.bin') '~/environment-claude' ([Text.UTF8Encoding]::new($false))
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
mcp_servers = { remote = { env = { CUSTOM_TOKEN = "$($probes['codex-root-env'])" }, http_headers = { "X-Tenant-Token" = "$($probes['codex-headers'])" }, bearer_token_env_var = "SYNTHETIC_MCP_BEARER" } }
mcp_servers."direct".env.CUSTOM_TOKEN = "$dottedValue"
[mcp_servers.inline]
env = { customInlineToken = "$($probes['codex-inline-env'])" }
[mcp_servers.standard.env]
customHeaderToken = "$($probes['codex-env'])"
customMultiToken = """
$($multilineValue.Substring(0,12))\
  $($multilineValue.Substring(12))"""
[model_providers.fixture]
name = "fixture"
experimental_bearer_token = "$($probes['codex-provider-bearer'])"
env_key = "SYNTHETIC_PROVIDER_ENV"
http_headers = { "X-Provider-Key" = "$($probes['codex-provider-header'])" }
env_http_headers = { Authorization = "SYNTHETIC_PROVIDER_HEADER_ENV", "X-Company-Gateway" = "SYNTHETIC_OPAQUE_GATEWAY" }
[[extras]]
name = "one"
[[extras]]
frequency = 2
[[extras]]
enabled = true
"@
$environment = @{
  ANTHROPIC_API_KEY = $environmentKey; CLAUDE_CODE_OAUTH_TOKEN = $probes['claude-oauth']
  GITHUB_TOKEN = $probes.github; GITLAB_TOKEN = $probes.gitlab; SYNTHETIC_MCP_BEARER = $probes['custom-bearer']
  SYNTHETIC_PROVIDER_ENV = $probes['codex-provider-env']
  SYNTHETIC_PROVIDER_HEADER_ENV = $probes['codex-provider-env-header']
  SYNTHETIC_OPAQUE_GATEWAY = $probes['codex-opaque-gateway-header']
}
Put (Join-Path $Root 'engine-environment.json') (ConvertTo-Json -InputObject @(
  $environment.GetEnumerator() | ForEach-Object { @{ name = $_.Key; value = $_.Value } }
))
Put (Join-Path $state 'PeaServer\userdata\settings.json') (@{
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
Put $managed (@{ env = @{ CUSTOM_TOKEN = $probes['managed-claude'] } } | ConvertTo-Json)
Put (Join-Path $peaClaude 'pea-mcp.json') (@{ mcpServers = @{ pea = @{
  headers = @{ 'X-Tenant-Token' = $probes['pea-headers'] }; env = @{ CUSTOM_TOKEN = $probes['pea-env'] }; args = @($peaArgument)
} } } | ConvertTo-Json -Depth 8)
Put (Join-Path $state 'homes.json') (@{ firm = $firm } | ConvertTo-Json)
$manifestPath = Join-Path $state 'diagnostics-homes.json'
$baselineManifest = @{
  schemaVersion = 1; firm = $firm
  codex = @($explicit, (Join-Path $Root 'user\.codex'), (Join-Path $Root 'user\configured-codex'),
    (Join-Path $Root 'user\shadow-codex'), (Join-Path $Root 'user\environment-codex'),
    (Join-Path $state 'relative-codex'))
  claude = @($peaClaude, (Join-Path $Root 'user\.claude'), (Join-Path $Root 'user\configured-claude'), $claudeEnvironmentHome)
  claudeConfigFiles = @($managed)
}
function New-Location([string]$locationPath, [string]$status = 'present') { @{ path = $locationPath; status = $status } }
$manifest = @{
  schemaVersion = 2; firm = New-Location $firm
  codex = @($baselineManifest.codex | ForEach-Object { New-Location $_ }) + @(New-Location (Join-Path $Root 'not-installed') 'absent')
  claude = @($baselineManifest.claude | ForEach-Object { New-Location $_ })
  claudeConfigFiles = @(New-Location $managed)
}
Put (Join-Path $product 'product.payloads.json') '{"product":"Pe.Tools","version":"0.7.41"}'
Put $manifestPath ($manifest | ConvertTo-Json -Depth 8)
$engineLogs = Join-Path $state 'PeaServer\userdata\logs'
Put (Join-Path $product 'logs\tray.log.txt') 'WebView2 startup failed at runtime discovery'
Put (Join-Path $engineLogs 'event-loop-stalls.ndjson') '{"delayMaxMs":5315}'
$relayWitness = '{"message":"synthetic transport warning"}'
Put (Join-Path $engineLogs 'relay-client.ndjson.1') $relayWitness
# The historical exporter reads the pre-PeaServer location and publishes it under state\t3\logs.
Put (Join-Path $state 't3\userdata\logs\relay-client.ndjson.1') $relayWitness
Put (Join-Path $engineLogs 'review-transcript.jsonl') ('unexpected synthetic transcript ' + $probes['explicit-engine'])
Put (Join-Path $engineLogs 'server.trace.ndjson') 'unexpected synthetic trace'
Put (Join-Path $engineLogs 'boot-service.log') 'unexpected synthetic server stdout'
$outside = $Root + '-outside'
Put (Join-Path $outside 'auth.json') 'Deliberately malformed. A credential read would abort the export.'
$junction = Join-Path $Root 'user\external-codex'
New-Item -ItemType Junction -Path $junction -Target $outside | Out-Null
$knownKeyPath = Join-Path $state 'keys.json'
$short = 'xqz'
$lowEntropy = 'aaaaaaaaaabaaaaaa'
$displaySecret = 'V4q9mT2sx'
$displayDigits = '719284657'
$marker = '<redacted>'
$guaranteed = @($probes.Values)
Put $knownKeyPath (@{ 'openai.api-key' = $storeKey; testOutput = $probes.username; exception = $probes.stderr
  cutoff = $probes.cutoff; short = $short; low = $lowEntropy; marker = $marker; display = $displaySecret; numeric = $displayDigits } | ConvertTo-Json)
$foldedBlob = (Encoded ('abc' + $probes['t3-key'] + [char]1)).TrimEnd('=').Replace('+','-').Replace('/','_')
$encodedUrl = (Encoded ('prefix:' + $probes['aps-token'] + '/~?')).TrimEnd('=').Replace('+','-').Replace('/','_')
$folded = [regex]::Replace($foldedBlob, '.{10}(?=.)', ('$0' + " `t"))
$shortEncoded = (Encoded $short).TrimEnd('=').Replace('+','-').Replace('/','_')
$plainProbes = (($probes.Keys | Where-Object { $_ -ne 'cookie-db' } | ForEach-Object { "[$_] $($probes[$_])" }) -join "`r`n")
$displayFields = @{
  title = $displaySecret
  assistant = @{ text = $displaySecret }
  tool = @{ title = $displaySecret; output = $displaySecret }
  plan = @{ steps = @($displaySecret) }
  number = [int]$displayDigits
} | ConvertTo-Json -Depth 4 -Compress
Put (Join-Path $product ('logs\host-' + $probes.username + '.log')) @"
Inventory values:
Switching to production mode for the test.
! $plainProbes
Display fields: $displayFields
{"n":17192846570}
{"n":719284657}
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
Put ($update + '.legs\0000000001.json') '{"name":"install","status":"started"}'
Put ($update + '.legs\0000000002.json') '{"name":"done","status":"ok","sealedLegs":["0000000001.json"]}'
Put ($update + '.legs\0000000003.json') ('x' * 129KB)
Put ($update + '.legs\0000000004.json.fixture.tmp') 'uncommitted step'
Put ($update + '.legs\misc.json') 'unrelated JSON'
Put ($update + '.legs\nested\0000000005.json') 'unrelated nested JSON'
Put ($update + '.msi.log') (('fixture log row' + [Environment]::NewLine) * 1000 + "safe final log line $providerKey")
Put (Join-Path $state 'service\host.json.123.revit.json') '{"pid":123,"connections":{"restored":"2026-12-02T01:02:03Z"}}'
Put (Join-Path $state "service\host.json.$request.renderer.json") '{"status":"ready","timestamp":"1234567"}'
$journalPath = 'local\Autodesk\Revit\Autodesk Revit 2025\Journals'
$journal = @"
'C 17-Dec-2026 13:45:02.704;  started recording journal file
' Release: 2025.5.1
' 0:< API_ERROR { Starting External Application: Pe.App, Class: private-journal-name }
' 0:< API_SUCCESS { Starting External Application: Pe.Revit.Sdk.Bootstrap, Class: private-journal-name }
' 17.357114    2:<<FormOrAbandon::openFromModelPath [C:\private-journal-name.rvt]
' 0:< API_ERROR { System.InvalidOperationException exception(private-journal-name) }
'    at Pe.Revit.Bridge.private-journal-name()
' 0:< Schema Conflict with private-journal-name
' 0:< ExceptionCode=0xe0434352 ExceptionFlags=0x1
' 0:< ExceptionCode=0xc0000005 ExceptionFlags=0x1
' 0:< unhandledExceptionFilter is executed
  Jrn.Command "Internal", "private-journal-name"
https://private-journal-name.example/ $serviceToken $providerKey
'C 17-Dec-2026 13:50:51.910;  Journal Exit
"@
Put (Join-Path $Root "$journalPath\journal.0123.txt") $journal
$previousUserName = $env:USERNAME
try {
  $env:USERNAME = $probes.username
  $export = @(& $exporter -FixtureRoot $Root -Destination $destination -MaxFullTextBytes 8192 *>&1)
} finally { $env:USERNAME = $previousUserName }
if (!($export -match '^DONE:')) { throw 'Fixture export did not publish.' }
$archive = Get-ChildItem -LiteralPath $destination -Filter '*.zip'
$expanded = Join-Path $Root 'expanded'
[IO.Compression.ZipFile]::ExtractToDirectory($archive.FullName, $expanded)
function Assert-JournalSummary([string]$text) {
  $evidence = ConvertFrom-Json -InputObject $text
  if ($text -match 'private-journal-name|Jrn.Command|https?://|synthetic' -or $evidence.headTailOnly -or
      $evidence.release -ne '2025.5.1' -or $evidence.firstMarkerLocal -ne '17-Dec-2026 13:45:02.704' -or
      $evidence.lastMarkerLocal -ne '17-Dec-2026 13:50:51.910' -or !$evidence.journalExitMarker -or
      !$evidence.schemaConflictMarker -or !$evidence.unhandledMarker -or
      ($evidence.lastExceptionCodes -join ',') -ne '0xe0434352,0xc0000005' -or
      $evidence.exceptionTypes -notcontains 'InvalidOperationException' -or $evidence.stackNamespaces -notcontains 'Pe.Revit.Bridge' -or
      $evidence.peStartup -notcontains 'Pe.App ERROR' -or
      $evidence.peStartup -notcontains 'Pe.Revit.Sdk.Bootstrap SUCCESS' -or $evidence.last20ModelOpenSeconds[0] -ne 17.357114) {
    throw 'Journal projection leaked text or lost diagnostic markers.'
  }
}
Assert-JournalSummary ([IO.File]::ReadAllText((Join-Path $expanded 'revit\2025\journal.0123.summary.json')))
foreach ($path in $secretPaths) {
  if (Test-Path -LiteralPath (Join-Path $expanded "state\$path")) { throw 'A named credential appeared in the archive.' }
}
foreach ($file in Get-ChildItem -LiteralPath $expanded -Recurse -File) {
  $content = [IO.File]::ReadAllText($file.FullName)
  if ($content.Contains($relayWitness)) { throw 'The current export included the planted relay log.' }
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
  @{ path = "update-receipts\dir\$request.1-1.started.json.legs\0000000001.json"; text = '"name":"install"' },
  @{ path = "update-receipts\dir\$request.1-1.started.json.legs\0000000002.json"; text = '"sealedLegs":["0000000001.json"]' },
  @{ path = "installer\update\$request.1-1.started.json.msi.log.tail"; text = 'safe final log line' },
  @{ path = 'state\service\host.json.123.revit.json'; text = '2026-12-02T01:02:03Z' },
  @{ path = "state\service\host.json.$request.renderer.json"; text = '"status":"ready"' },
  @{ path = 'state\browser\fixture-session\worker-error.txt'; text = 'safe worker detail' },
  @{ path = 'state\PeaServer\userdata\logs\event-loop-stalls.ndjson'; text = '5315' },
  @{ path = 'product\logs\tray.log.txt'; text = 'WebView2 startup failed at runtime discovery' },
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
$credentialInventory = @{ verified = $true }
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
$windows = $guaranteed + @($foldedBlob, $encodedUrl, $folded, [string]$summaryNumber, $peaArgument)
Assert-NoCredentialWindow ($export -join [Environment]::NewLine) $windows
foreach ($item in Get-ChildItem -LiteralPath $destination) { Assert-NoCredentialWindow $item.Name $windows }
$publishedZip = [IO.Compression.ZipFile]::OpenRead($published.FullName)
try {
  $allowed = @(
    '^(?:SUMMARY\.md|_export-log\.txt)$',
    '^product/logs/host(?:[-.][\w.-]+)?\.log(?:\.\d+)?(?:\.tail)?$',
    '^state/(?:install\.json|browser/fixture-session/(?:session\.json|worker-error\.txt|lifecycle-timeline\.jsonl|screen\.png)|captures/blobs/[a-f0-9]{64}\.png)$',
    '^(?:update-receipts/dir/[a-f0-9.-]+\.started\.json\.(?:legs\.jsonl|timings\.json)|installer/update/[a-f0-9.-]+\.started\.json\.msi\.log\.tail)$',
    '^update-receipts/dir/[a-f0-9.-]+\.started\.json\.legs/000000000[12]\.json$',
    '^state/service/host\.json\.(?:123\.revit|[a-f0-9-]{36}\.renderer)\.json$',
    '^state/PeaServer/userdata/logs/event-loop-stalls\.ndjson$',
    '^product/logs/tray\.log\.txt$',
    '^revit/2025/journal\.0123\.summary\.json$',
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
if (!($export -match 'Skipped a short or previously masked value from Pea keys')) { throw 'The fixture did not see the credential inventory notice.' }
if (!$safeLog.Contains('Switching to production mode for the test.')) { throw 'An ordinary environment value was masked.' }
$displayLine = ($safeLog -split '\r?\n' | Where-Object { $_.StartsWith('Display fields: ') })
if ([regex]::Matches($displayLine, '<redacted>').Count -ne 6 -or $displayLine.Contains($displaySecret) -or $displayLine.Contains($displayDigits)) {
  throw 'The exported display fields did not all mask the registered credential.'
}
if ((ConvertFrom-Json $displayLine.Substring('Display fields: '.Length)).number -cne '<redacted>') {
  throw 'The masked number did not remain valid JSON.'
}
$numericLines = @($safeLog -split '\r?\n' | Where-Object { $_.StartsWith('{"n":') })
if ($numericLines.Count -ne 2 -or
    (ConvertFrom-Json $numericLines[0] -ErrorAction Stop).n -ne 17192846570 -or
    (ConvertFrom-Json $numericLines[1] -ErrorAction Stop).n -cne '<redacted>') {
  throw 'The exporter did not preserve the longer JSON number and quote the exact redaction.'
}
$configFiles = Get-ChildItem -LiteralPath (Join-Path $expanded 'config') -File
$shapes = @($configFiles | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json })
$claudeShape = $shapes | Where-Object { $_.fields.permissions } | Select-Object -First 1
$permissions = $claudeShape.fields.permissions.fields
if ($permissions.defaultMode.value -ne 'plan' -or $permissions.allow.type -ne 'array' -or
    $permissions.allow.length -ne 1 -or $permissions.allow.PSObject.Properties['items'] -or
    @($claudeShape.fields.env.fields.'<key>'.shapes | Where-Object { $_.type -eq 'string' -and !$_.PSObject.Properties['value'] }).Count -ne 4 -or
    @($claudeShape.fields.'<key>'.shapes | Where-Object type -eq 'number').Count -lt 2) {
  throw 'Claude summary exposed array elements, lost scalar types, or misplaced the approved enum.'
}
$toml = $shapes | Where-Object { $_.fields.approval_policy } | Select-Object -First 1
$extras = @($toml.fields.'<key>'.shapes | Where-Object { $_.type -eq 'array' -and $_.length -eq 3 })
if ($extras.Count -ne 1 -or @($extras[0].PSObject.Properties).Count -ne 2) {
  throw 'Repeated TOML tables did not summarize as length only.'
}
if ($toml.fields.approval_policy.value -ne 'on-request' -or
    !($toml.fields.'<key>'.shapes | Where-Object { $_.type -eq 'array' -and $_.length -eq 2 -and !$_.PSObject.Properties['items'] })) {
  throw 'Codex summary did not preserve the approved enum and unknown-key count.'
}
foreach ($config in $configFiles) {
  if ((Get-Content -LiteralPath $config.FullName -Raw) -match 'privateObjectKey|privateArrayKey|"value"\s*:\s*"on-request"' -and
      $config.Name -notlike '*-config.toml.summary.json') { throw 'The configuration summary exposed a private key or nested value.' }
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
$invalidArgs = Join-Path $Root 'parameter-caller.ps1'
Put $invalidArgs @"
`$e = '$exporter'
`$r = '$Root'
& `$e -Destination 'copy-$($probes.stderr)' -MaxFileBytes 1 -FixtureRoot `$r
exit `$LASTEXITCODE
"@
Invoke-FailureFixture $invalidArgs 'MaxFileBytes must be an integer' 'parameter-error'

foreach ($typo in '-MaxFielBytes 1','-Destinaton x') {
  $label = $typo.Split(' ')[0].TrimStart('-')
  $destinationPath = Join-Path $Root $label
  $typoCaller = Join-Path $Root "$label.ps1"
  Put $typoCaller @"
`$e = '$exporter'
`$r = '$Root'
`$d = '$destinationPath'
& `$e $typo -FixtureRoot `$r -Destination `$d # $($probes.stderr)
exit `$LASTEXITCODE
"@
  Invoke-FailureFixture $typoCaller 'Unrecognized diagnostics arguments' $label
  if (Get-ChildItem -LiteralPath $destinationPath -Filter '*.zip' -ErrorAction SilentlyContinue) {
    throw 'A mistyped argument published a ZIP.'
  }
}

# Exercise the production-mode manifest parser without probing a drive root or a network path.
foreach ($invalidPath in 'C:\', 'C:\test\..', '\\example.invalid\export') {
  $invalid = $manifest.Clone()
  $invalid.codex = @(New-Location $invalidPath)
  Put $manifestPath ($invalid | ConvertTo-Json -Depth 8)
  $rejected = $false
  try { $null = Read-DiagnosticHomes $state '' }
  catch { $rejected = $_.Exception.Message -match 'local drive paths below the drive root' }
  if (!$rejected) { throw 'The production manifest parser accepted a drive root or UNC path.' }
}

# A new install has no manifest, even if the host has already written logs.
foreach ($scenario in 'clean','retired','upgraded') {
  $cleanRoot = Join-Path $Root $scenario
  $cleanProduct = Join-Path $cleanRoot 'local\Positive Energy\Pe.Tools'
  if ($scenario -eq 'retired') {
    Put (Join-Path $cleanProduct 'product.payloads.json') '{"product":"Pe.Tools","version":"0.7.41"}'
    Put (Join-Path $cleanRoot 'local\Positive Energy\Pe.Tools\state\diagnostics-homes.json') '{"schemaVersion":1}'
  } elseif ($scenario -eq 'upgraded') {
    Put (Join-Path $cleanProduct 'product.payloads.json') '{"product":"Pe.Tools","version":"0.7.42"}'
    # These old paths still exist but are outside this installation. Never consult them.
    Put (Join-Path $cleanProduct 'state\diagnostics-homes.json') ($manifest | ConvertTo-Json -Depth 8)
    $journals = Join-Path $cleanRoot $journalPath
    Put (Join-Path $cleanProduct 'state\service\host.json') (@{ token = $serviceToken } | ConvertTo-Json)
    foreach ($leaf in 'journal.0123.txt','journal.0124.txt','journal.0125.txt','journal.0126.txt','journal.private.txt',
        'journal.0123.dmp','nested\journal.0130.txt') {
      Put (Join-Path $journals $leaf) $journal
    }
    (Get-Item -LiteralPath (Join-Path $journals 'journal.0126.txt')).LastWriteTime = (Get-Date).AddHours(-1)
    $old = Join-Path $cleanRoot ($journalPath.Replace('2025','2024') + '\journal.0122.txt')
    Put $old $journal
    (Get-Item -LiteralPath $old).LastWriteTime = (Get-Date).AddDays(-8)
    $large = Join-Path $cleanRoot ($journalPath.Replace('2025','2026') + '\journal.0022.txt')
    Put $large ($journal + (' ' * 4096))
    $sparse = [IO.File]::OpenWrite($large)
    try { $sparse.SetLength(25MB) } finally { $sparse.Dispose() }
    [IO.File]::AppendAllText($large, [Environment]::NewLine + "'C 17-Dec-2026 13:55:12.955;  Journal Exit")
  }
  Put (Join-Path $cleanProduct "state\service\host.json.$request.renderer.json") '{"status":"failed","detail":"do-not-copy"}'
  $cleanDestination = Join-Path $cleanRoot 'published'
  Put (Join-Path $cleanRoot 'local\Positive Energy\Pe.Tools\logs\host.log') 'uncatalogued provider text'
  Put (Join-Path $cleanRoot 'local\Positive Energy\Pe.Tools\state\PeaServer\userdata\logs\event-loop-stalls.ndjson') (@(
    '{"delayMaxMs":1234,"detail":"do-not-copy"}', '{"delayMaxMs":12.5}', '{"delayMaxMs":"do-not-copy"}', 'partial'
  ) -join [Environment]::NewLine)
  $cleanOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $exporter -FixtureRoot $cleanRoot -Destination $cleanDestination
  if ($LASTEXITCODE -ne 0 -or !($cleanOutput -match '^DONE:')) { throw "Limited export failed for $scenario." }
  $summary = Get-Content (Join-Path $cleanDestination '*.SUMMARY.md') -Raw
  if ($summary -notmatch 'Valid samples 2. Peak delay in ms 1234' -or $summary -match 'do-not-copy' -or
      $summary -notmatch 'Tray startup observations. Ready 0. Failed 1.') {
    throw "Limited export lost the PeaServer timing summary or copied raw text for $scenario."
  }
  $cleanArchive = [IO.Compression.ZipFile]::OpenRead((Get-ChildItem -LiteralPath $cleanDestination -Filter '*.zip').FullName)
  try {
    $names = @($cleanArchive.Entries.FullName -replace '\\','/')
    if ($scenario -eq 'upgraded') {
      $journalNames = @($names -match '^revit/')
      if ($journalNames.Count -ne 4 -or $journalNames -notmatch '^revit/(?:2025/journal\.012[345]|2026/journal\.0022)\.summary\.json$') {
        throw 'The limited export exceeded the recent journal allowlist.'
      }
      foreach ($entry in $cleanArchive.Entries) {
        $reader = [IO.StreamReader]::new($entry.Open())
        try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
        if ($body -match 'private-journal-name|Jrn.Command') { throw 'The limited export leaked journal text.' }
        if ($entry.Name -eq 'journal.0123.summary.json') { Assert-JournalSummary $body }
        if ($entry.Name -eq 'journal.0022.summary.json') {
          $evidence = ConvertFrom-Json -InputObject $body
          if (!$evidence.headTailOnly -or $evidence.release -ne '2025.5.1' -or $evidence.lastMarkerLocal -ne '17-Dec-2026 13:55:12.955') {
            throw 'The oversized journal summary missed head or tail evidence.'
          }
        }
      }
    }
    if ($names -match 'host\.log|event-loop-stalls' -or !($names -match 'product/logs/withheld-') -or $names -notcontains 'SUMMARY.md') {
      throw 'Clean export failed to withhold unverified logs or publish its summary.'
    }
  } finally { $cleanArchive.Dispose() }
}

$journalCaller = Join-Path $Root 'journal-caller.ps1'
Put $journalCaller "& '$exporter' -FixtureRoot '$cleanRoot' -IncludeRevitJournals -Destination '$Root\forbidden'`nexit `$LASTEXITCODE"
Invoke-FailureFixture $journalCaller 'Omit -Destination' 'journal-destination'
if (Test-Path -LiteralPath (Join-Path $Root 'forbidden')) { throw 'Journal text was sent to a supplied destination.' }
$reviewOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $exporter -FixtureRoot $cleanRoot -IncludeRevitJournals
if ($LASTEXITCODE -ne 0 -or !($reviewOutput -match 'LOCAL REVIEW ONLY')) { throw 'The local review export failed or omitted its warning.' }
$review = Join-Path $cleanRoot 'local\Pe.Diagnostics-Review'
$reviewArchive = [IO.Compression.ZipFile]::OpenRead((Get-ChildItem -LiteralPath $review -Filter '*.zip').FullName)
try {
  $reviewNames = @($reviewArchive.Entries.FullName -replace '\\','/')
  if ($reviewNames -match 'host\.log|event-loop-stalls|journal\.0126|journal\.private|journal\.0022\.txt|\.dmp' -or
      $reviewNames -notcontains 'revit/2025/journal.0123.txt') { throw 'Journal review widened the collection boundary.' }
  $entry = $reviewArchive.Entries | Where-Object Name -EQ 'journal.0123.txt'
  $reader = [IO.StreamReader]::new($entry.Open())
  try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
  if (!$body.Contains('FormOrAbandon::openFromModelPath') -or !$body.Contains('<redacted>') -or
      $body.Contains($serviceToken) -or $body.Contains($providerKey)) { throw 'The journal review copy lost its content or exposed a credential.' }
} finally { $reviewArchive.Dispose() }

$stale = $manifest.Clone()
$stale.codex = @(New-Location (Join-Path $Root 'missing-codex'))
$stale.claude = @((New-Location (Join-Path $Root 'missing-claude')), (New-Location (Join-Path $Root 'user\.claude')), (New-Location $junction))
[IO.File]::Move($managed, ($managed + '.removed'))
Put $manifestPath ($stale | ConvertTo-Json -Depth 8)
$staleDestination = Join-Path $Root 'stale'
$staleStdout = Join-Path $Root 'stale.stdout.txt'
$staleStderr = Join-Path $Root 'stale.stderr.txt'
try {
  $staleArgs = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -FixtureRoot "{1}" -Destination "{2}"' -f $exporter, $Root, $staleDestination
  $staleProcess = Start-Process powershell.exe -ArgumentList $staleArgs -WorkingDirectory $Root -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $staleStdout -RedirectStandardError $staleStderr
  $staleOutput = [IO.File]::ReadAllText($staleStdout)
  Assert-NoCredentialWindow ($staleOutput + [IO.File]::ReadAllText($staleStderr)) $windows 'stale export output'
  if ($staleProcess.ExitCode -ne 0 -or $staleOutput -notmatch '(?m)^DONE:') { throw 'The stale manifest export did not publish with exit zero.' }
} finally { [IO.Directory]::Delete($junction) }
$staleArchive = [IO.Compression.ZipFile]::OpenRead((Get-ChildItem -LiteralPath $staleDestination -Filter '*.zip').FullName)
try {
  Assert-ArchiveWindows $staleArchive $windows
  $names = @($staleArchive.Entries | ForEach-Object { $_.FullName -replace '\\','/' })
  foreach ($pattern in 'product/logs/withheld-', 'state/PeaServer/userdata/logs/withheld-', 'state/browser/fixture-session/withheld-',
      'installer/update/withheld-', 'state/install.json', 'state/captures/blobs/', 'config/') {
    if (!($names -match [regex]::Escape($pattern))) { throw "Expected stale-manifest evidence was missing for $pattern." }
  }
  foreach ($entry in $staleArchive.Entries | Where-Object Name -Like 'withheld-*') {
    $reader = [IO.StreamReader]::new($entry.Open())
    try { if ($reader.ReadToEnd() -notmatch '^withheld: credential inventory could not be verified for [^\r\n]+\r?\n\z') { throw 'A log placeholder was invalid.' } }
    finally { $reader.Dispose() }
  }
  if ($names -match 'host\.log|event-loop-stalls|relay-client|worker-error|\.msi\.log') { throw 'A raw log remained in the stale export.' }
} finally { $staleArchive.Dispose() }
[IO.File]::Move(($managed + '.removed'), $managed)
Put $manifestPath ($manifest | ConvertTo-Json -Depth 8)

if ($BaselineExporter) {
  $baseline = [IO.Path]::GetFullPath($BaselineExporter)
  foreach ($label in 'MaxFielBytes','Destinaton') {
    $callerFile = Join-Path $Root "$label-baseline.ps1"
    $original = Get-Content -LiteralPath (Join-Path $Root "$label.ps1") -Raw
    $output = Join-Path $Root "$label-baseline"
    Put $callerFile ($original.Replace($exporter, $baseline).Replace((Join-Path $Root $label), $output))
    $stdout = Join-Path $Root "$label-baseline.stdout.txt"
    $stderr = Join-Path $Root "$label-baseline.stderr.txt"
    $process = Start-Process powershell.exe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $callerFile) -WorkingDirectory $Root -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $zipFile = Get-ChildItem -LiteralPath $output -Filter '*.zip'
    if ($process.ExitCode -ne 0 -or !$zipFile -or ([IO.File]::ReadAllText($stderr)).Trim()) {
      throw 'The baseline did not reproduce publication after a mistyped argument.'
    }
  }
  $expandedBaseline = Join-Path $Root 'baseline-expanded'
  [IO.Compression.ZipFile]::ExtractToDirectory($zipFile.FullName, $expandedBaseline)
  $baselineRelay = Join-Path $expandedBaseline 'state\t3\logs\relay-client.ndjson.1'
  if (!(Test-Path -LiteralPath $baselineRelay) -or [IO.File]::ReadAllText($baselineRelay) -cne $relayWitness) {
    throw 'The baseline did not include the planted relay log.'
  }
  $oldToml = Get-ChildItem -LiteralPath (Join-Path $expandedBaseline 'config') -Filter '*-config.toml.summary.json' |
    ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } |
    Where-Object { $_.fields.approval_policy } | Select-Object -First 1
  if (!($oldToml.fields.'<key>'.shapes | Where-Object { $_.type -eq 'object' -and $_.fields.'<key>'.count -eq 3 }) -or
      ($oldToml.fields.'<key>'.shapes | Where-Object { $_.type -eq 'array' -and $_.length -eq 3 })) {
    throw 'The baseline did not merge the repeated TOML table members.'
  }
  Write-Output 'The baseline reproduced both argument publications, relay-log exposure, and merged array tables.'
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
Write-Output "Published ZIP and console passed credential inventory, journal summaries and local review, folded encodings, cutoff, names, junction, error, thumbnail, and must-survive fixtures. Evidence: $Root"
