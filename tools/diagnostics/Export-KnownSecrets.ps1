# Credential source inventory. Values stay in memory; the source files are never staged.
$engineConfigs = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
function Resolve-DiagnosticPath([string]$path, [string[]]$roots) {
  if (!$path) { return }
  try { $full = [IO.Path]::GetFullPath($path) }
  catch { throw 'Could not resolve a diagnostic source path.' }
  $verified = $null
  foreach ($root in $roots) {
    $base = [IO.Path]::GetFullPath($root).TrimEnd('\')
    if ($full -ine $base -and !$full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
    if (!$verified) {
      try { $verified = [PeDiagnostics.ExactSecrets]::RealPath($full) }
      catch { throw 'Could not verify a diagnostic source path.' }
    }
    if (!$verified) { return }
    # Also check the lexical root so a junction replacing the root itself cannot widen scope.
    if ($verified -ieq $base -or $verified.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { return $verified }
  }
  $null = $inventoryNotes.Add('Refused a credential source outside the exported home.')
}

function Get-DiagnosticFiles([string]$directory) {
  $pending = [Collections.Generic.Queue[string]]::new()
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $pending.Enqueue($directory)
  while ($pending.Count) {
    $safe = Resolve-DiagnosticPath $pending.Dequeue() @($directory)
    if (!$safe -or ![IO.Directory]::Exists($safe) -or !$seen.Add($safe)) { continue }
    foreach ($item in Get-ChildItem -LiteralPath $safe -Force) {
      if ($item.PSIsContainer) { $pending.Enqueue($item.FullName); continue }
      Resolve-DiagnosticPath $item.FullName @($directory)
    }
  }
}

function Read-DiagnosticJson([string]$path, [string]$source) {
  try { [IO.File]::ReadAllText($path) | ConvertFrom-Json -ErrorAction Stop }
  catch { throw "Could not read the $source credential source as JSON." }
}

function Remember-EncodedCredential([string]$encoded, [string]$source) {
  Remember-Credential $encoded $source
  Remember-Credential ($encoded.TrimEnd('=')) $source
  Remember-Credential ($encoded.TrimEnd('=').Replace('+','-').Replace('/','_')) $source
}

$tomlKeyPart = '[\w-]+|"(?:\\.|[^"\\])*"|''[^'']*'''
$tomlKey = "(?:$tomlKeyPart)(?:[ \t]*\.[ \t]*(?:$tomlKeyPart))*"
$tomlText = @'
"""(?:\\[\s\S]|(?!""")[\s\S])*"""|'''(?:(?!''')[\s\S])*'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'
'@

function Get-CodexTomlSettings([string]$text) {
  $table = ''
  $end = 0
  $rows = '(?m)^[ \t]*(?:\[(?<arrayTable>\[)?[ \t]*(?<table>' + $tomlKey + ')[ \t]*\]\]?[ \t]*(?:#[^\r\n]*)?|(?<name>' +
    $tomlKey + ')[ \t]*=[ \t]*(?<value>(?:' + $tomlText + ')[^\r\n]*|[^\r\n]*))'
  foreach ($row in [regex]::Matches($text, $rows)) {
    if ($row.Index -lt $end) { continue }
    if ($row.Groups['table'].Success) {
      $table = $row.Groups['table'].Value
      if ($row.Groups['arrayTable'].Success) { [pscustomobject]@{ table = $table; arrayTable = $true } }
    } else {
      $group = $row.Groups['value']
      $value = $group.Value
      if ($value -match '^[\[{]') {
        $depth = 0
        $brackets = [regex]"(?:$tomlText)|#[^\r\n]*|[\[\]{}]"
        foreach ($part in $brackets.Matches($text, $group.Index)) {
          if ($part.Value -in '[','{') { $depth++ }
          elseif ($part.Value -in ']','}') { $depth-- }
          if ($depth -eq 0) {
            $end = $part.Index + $part.Length
            $value = $text.Substring($group.Index, $end - $group.Index)
            break
          }
        }
      }
      [pscustomobject]@{ table = $table; name = $row.Groups['name'].Value; value = $value }
    }
  }
}

function Get-CodexTomlStrings([string]$text) {
  foreach ($match in [regex]::Matches($text, "(?<string>$tomlText)|#[^\r\n]*")) {
    if (!$match.Groups['string'].Success -or $text.Substring($match.Index + $match.Length) -match '^[ \t]*=') { continue }
    $value = $match.Value
    $multiline = $value.StartsWith('"""') -or $value.StartsWith("'''")
    $quoteSize = if ($multiline) { 3 } else { 1 }
    $content = $value.Substring($quoteSize, $value.Length - 2 * $quoteSize)
    if ($multiline) { $content = $content -replace '^\r?\n', '' }
    if ($value.StartsWith("'")) { $content; continue }
    $content = [regex]::Replace($content, '\\(?:[ \t]*\r?\n[ \t\r\n]*|U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|[btnfr"\\])', {
      param($escape)
      switch ($escape.Value[1]) {
        { $_ -cin 'U','u' } { [char]::ConvertFromUtf32([Convert]::ToInt32($escape.Value.Substring(2),16)); break }
        'b' { [string][char]8; break }
        't' { [string][char]9; break }
        'n' { [string][char]10; break }
        'f' { [string][char]12; break }
        'r' { [string][char]13; break }
        '"' { '"'; break }
        '\' { '\'; break }
        default { '' }
      }
    })
    $content
  }
}

function Read-TomlNode([Text.RegularExpressions.Match[]]$tokens, [ref]$position) {
  if ($position.Value -ge $tokens.Count) { throw 'Incomplete Codex configuration value.' }
  $token = $tokens[$position.Value].Value
  $position.Value++
  if ($token -eq '{' -or $token -eq '[') {
    $table = $token -eq '{'
    $close = if ($table) { '}' } else { ']' }
    $fields = [ordered]@{}
    $items = [Collections.Generic.List[object]]::new()
    while ($position.Value -lt $tokens.Count -and $tokens[$position.Value].Value -ne $close) {
      if ($table) {
        $parts = [Collections.Generic.List[string]]::new()
        while ($position.Value -lt $tokens.Count -and $tokens[$position.Value].Value -ne '=') {
          $key = $tokens[$position.Value].Value
          if ($key -ne '.') { $parts.Add($key.Trim([char]34,[char]39)) }
          $position.Value++
        }
        if (!$parts.Count -or $position.Value -ge $tokens.Count) { throw 'Invalid inline Codex configuration table.' }
        $position.Value++
        $map = $fields
        for ($index = 0; $index -lt $parts.Count - 1; $index++) {
          if (!$map.Contains($parts[$index])) { $map[$parts[$index]] = [ordered]@{} }
          $map = $map[$parts[$index]]
        }
        $map[$parts[$parts.Count - 1]] = Read-TomlNode $tokens $position
      } else { $items.Add((Read-TomlNode $tokens $position)) }
      if ($position.Value -ge $tokens.Count -or $tokens[$position.Value].Value -ne ',') { break }
      $position.Value++
    }
    if ($position.Value -ge $tokens.Count -or $tokens[$position.Value].Value -ne $close) { throw 'Unclosed Codex configuration value.' }
    $position.Value++
    if ($table) { return $fields }
    return ,$items.ToArray()
  }
  if ($token -match '^["'']') { return [string](Get-CodexTomlStrings $token | Select-Object -First 1) }
  if ($token -cin 'true','false') { return ($token -ceq 'true') }
  if ($token -match '^(?:[-+]?\d|[-+]?(?:inf|nan)$)') {
    if ($position.Value + 1 -lt $tokens.Count -and $tokens[$position.Value].Value -eq '.' -and
        $tokens[$position.Value + 1].Value -match '^\d') { $position.Value += 2 }
    return [long]0
  }
  return $null
}

function Get-CodexConfig([string]$text, [switch]$IncludeArrayTables) {
  foreach ($row in Get-CodexTomlSettings $text) {
    $qualified = (@($row.table, $row.name) | Where-Object { $_ }) -join '.'
    $parts = @([regex]::Matches($qualified, $tomlKeyPart) | ForEach-Object { $_.Value.Trim([char]34,[char]39) })
    if ($row.arrayTable) {
      if ($IncludeArrayTables) { [pscustomobject]@{ path = $parts; arrayTable = $true } }
      continue
    }
    $value = [regex]::Matches($row.value, "(?:$tomlText)|#[^\r\n]*|[{}\[\],.=]|[^\s{}\[\],.=#]+") |
      Where-Object { !$_.Value.StartsWith('#') }
    $position = 0
    [pscustomobject]@{ path = $parts; node = (Read-TomlNode @($value) ([ref]$position)) }
  }
}

function Read-DiagnosticHomes([string]$state, [string]$fixture) {
  $path = Resolve-DiagnosticPath (Join-Path $state 'diagnostics-homes.json') @($state)
  if (!$path) { return }
  # Only the pre-PeaServer host maintained this inventory. A leftover file can
  # still name valid directories after an upgrade, regardless of its timestamp.
  $product = Split-Path -Parent $state
  $stamp = Resolve-DiagnosticPath (Join-Path $product 'product.payloads.json') @($product)
  if (!$stamp) { return }
  try { $release = Read-DiagnosticJson $stamp 'installed product' } catch { return }
  $version = $null
  if ($release.product -cne 'Pe.Tools' -or ![version]::TryParse([string]$release.version, [ref]$version) -or
      $version -ge [version]'0.7.42') { return }
  $manifest = Read-DiagnosticJson $path 'diagnostics homes'
  if ($manifest.schemaVersion -ne 2) { return }
  foreach ($property in 'firm','codex','claude','claudeConfigFiles') {
    $entries = $manifest.$property
    if (($property -eq 'firm' -and $entries -isnot [pscustomobject]) -or
        ($property -ne 'firm' -and $entries -isnot [array])) { throw 'Invalid diagnostics homes manifest.' }
    foreach ($entry in @($entries)) {
      if ($entry.status -cnotin 'present','absent' -or !$entry.PSObject.Properties['path']) {
        throw 'Invalid diagnostics home status.'
      }
      $value = $entry.path
      if ($null -eq $value -and $entry.status -ceq 'absent' -and $property -eq 'firm') { continue }
      if ($value -isnot [string] -or $value -notmatch '^[A-Za-z]:[/\\]' -or $value.Substring(2).Contains(':')) {
        throw 'Diagnostics homes must be local drive paths below the drive root.'
      }
      try { $full = [IO.Path]::GetFullPath($value) }
      catch { throw 'Invalid diagnostics home path.' }
      if ($full.TrimEnd('\') -ieq [IO.Path]::GetPathRoot($full).TrimEnd('\')) {
        throw 'Diagnostics homes must be local drive paths below the drive root.'
      }
      if ($fixture -and !$full.StartsWith($fixture.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The diagnostics homes manifest points outside the fixture.'
      }
    }
  }
  $manifest
}

# Verify the manifest path before opening inventory files. A missing optional file inside a
# readable home is ordinary. A recorded present home or standalone config that disappeared is not.
function Get-InventoryPath($entry, [switch]$File) {
  if (!$entry.path) { return }
  try {
    $item = Get-Item -LiteralPath $entry.path -Force -ErrorAction Stop
  } catch [Management.Automation.ItemNotFoundException] {
    if ($entry.status -ceq 'present') { $credentialInventory.verified = $false }
    return
  } catch {
    $credentialInventory.verified = $false
    return
  }
  $root = if ($File) { [IO.Path]::GetDirectoryName($item.FullName) } else { $item.FullName }
  try {
    $safe = Resolve-DiagnosticPath $item.FullName @($root)
    if (!$safe -or $item.PSIsContainer -eq [bool]$File) { $credentialInventory.verified = $false; return }
    if (!$File) { Get-ChildItem -LiteralPath $safe -Force -ErrorAction Stop | Out-Null }
    $safe
  } catch { $credentialInventory.verified = $false }
}

function Get-OptionalInventoryFile([string]$homePath, [string]$name) {
  try {
    $source = Join-Path $homePath $name
    $item = Get-Item -LiteralPath $source -Force -ErrorAction Stop
    $path = Resolve-DiagnosticPath $source @($homePath)
    if (!$path -or $item.PSIsContainer) { $credentialInventory.verified = $false; return }
    $path
  } catch [Management.Automation.ItemNotFoundException] {
    return
  } catch { $credentialInventory.verified = $false }
}

function Import-DiagnosticSecrets([string]$state, [string]$user, $manifest, [string]$fixture) {
  $engineVariables = 'OPENAI_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN',
    'LLAMA_CLOUD_API_KEY','PE_GATEWAY_API_KEY','PE_GATEWAY_TOKEN','GATEWAY_API_KEY','GATEWAY_TOKEN',
    'GITHUB_TOKEN','GITLAB_TOKEN'
  $credentialVariables = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $roots = @($state, $user)
  $t3 = Join-Path $state 'PeaServer'
  $engineFiles = 'auth.json','.credentials.json','pea-settings.json','settings.json','settings.local.json','config.toml','pea-mcp.json','.mcp.json'

  function Read-SecretFields($node, [string]$source, [bool]$everything = $false) {
    if ($node -is [string]) {
      if ($everything) { Remember-Credential $node $source }
    } elseif ($node -is [array]) {
      foreach ($entry in $node) { Read-SecretFields $entry $source $everything }
    } elseif ($node -is [pscustomobject]) {
      if ($node.sensitive -eq $true -or $node.name -in $engineVariables) {
        if (!($node.name -eq 'ANTHROPIC_AUTH_TOKEN' -and $node.value -ceq 'x')) { Remember-Credential $node.value $source }
      }
      foreach ($property in $node.PSObject.Properties) {
        $private = $everything -or $property.Name -in $engineVariables -or
          $property.Name -in 'key','accessKey','accountKey','clientAssertion','sharedAccessSignature' -or
          $property.Name -match '(?i)(?:secret|token|password|passwd|api[-_.]?key|credential|authorization|cookie)$'
        if ($property.Value -is [string]) {
          if (!$everything -and $property.Name -eq 'credential' -and $property.Value -in 'subscription','gateway-key','personal-key','firm-key') { continue }
          if ($private -and !($property.Name -eq 'ANTHROPIC_AUTH_TOKEN' -and $property.Value -ceq 'x')) {
            Remember-Credential $property.Value $source
            if ($property.Name -eq 'authorization' -and $property.Value -match '^Bearer\s+(.+)$') { Remember-Credential $Matches[1] $source }
          } elseif ($property.Name -in 'gateway','url','baseUrl') {
            $uri = $null
            if ([uri]::TryCreate($property.Value, [UriKind]::Absolute, [ref]$uri) -and $uri.UserInfo.Contains(':')) {
              Remember-Credential ([uri]::UnescapeDataString(($uri.UserInfo -split ':',2)[1])) $source
            }
          }
        } else { Read-SecretFields $property.Value $source $private }
      }
    }
  }

  $jsonSources = @(
    @($state, 'keys.json', 'Pea keys'),
    @($state, 'Agent\keys.json', 'Pea Agent keys'),
    @($state, 'agent-inference.json', 'gateway settings'),
    @($state, 'inference-endpoint.json', 'inference endpoint'),
    @($t3, 'userdata\settings.json', 'T3 settings'),
    @($state, 'service\host.json', 'host service'),
    @($state, 'aps-auth\credentials.json', 'APS credentials')
  )
  $firmPath = Get-InventoryPath $manifest.firm
  if ($firmPath) {
    $roots += $firmPath
    foreach ($name in 'keys.json','Settings\agent-inference.json','Settings\providers.json') {
      $firmFile = Get-OptionalInventoryFile $firmPath $name
      if (!$firmFile) { continue }
      try { $raw = [IO.File]::ReadAllText($firmFile) }
      catch { $credentialInventory.verified = $false; continue }
      try { $document = ConvertFrom-Json -InputObject $raw -ErrorAction Stop }
      catch { throw 'Could not read a firm credential source as JSON.' }
      Read-SecretFields $document 'firm credential source' ($name -eq 'keys.json')
    }
  }

  function Test-CredentialName([string]$name) {
    return $name -match '(?i)key|token|secret|password|passwd|auth|credential|bearer|cookie'
  }

  function Remember-ConfigCredential([string]$value) {
    Remember-Credential $value 'engine configuration'
    if ($value -match '^(?:Bearer|Basic)\s+(.+)$') {
      Remember-Credential $Matches[1] 'engine configuration'
    }
  }

  function Read-EngineConfig($node, [string[]]$path) {
    $name = $path[-1]
    $parent = if ($path.Count -gt 1) { $path[-2] }
    $grandparent = if ($path.Count -gt 2) { $path[-3] }
    if ($node -is [string]) {
      if ($name -in 'env_key','bearer_token_env_var','bearerTokenEnvVar','secret_env_var' -or
          ($name -eq 'env_var' -and (Test-CredentialName $parent)) -or
          $parent -eq 'env_http_headers' -or
          ($name -eq 'env' -and $grandparent -eq 'credentials')) {
        if ($node -match '^[A-Za-z_][A-Za-z0-9_]*$') { $null = $credentialVariables.Add($node) }
      } elseif ($name -eq 'ANTHROPIC_CUSTOM_HEADERS' -and $parent -eq 'env') {
        foreach ($line in ($node -split '\r?\n')) {
          if ($line -match '^\s*([\w-]+)\s*:\s*(.+?)\s*$') {
            $headerName, $headerValue = $Matches[1], $Matches[2]
            if (Test-CredentialName $headerName) { Remember-ConfigCredential $headerValue }
          }
        }
      } elseif (($parent -in 'headers','http_headers','env','query_params' -and (Test-CredentialName $name)) -or
          $name -match '(?i)(?:^|[_-])(?:key|secret|token|password|passwd|authorization|credential|bearer)$') {
        Remember-ConfigCredential $node
      }
      return
    }
    if ($node -is [Collections.IDictionary]) {
      foreach ($key in $node.Keys) { Read-EngineConfig $node[$key] ($path + [string]$key) }
    } elseif ($node -is [pscustomobject]) {
      foreach ($property in $node.PSObject.Properties) { Read-EngineConfig $property.Value ($path + $property.Name) }
    } elseif ($node -is [array]) {
      foreach ($item in $node) { Read-EngineConfig $item $path }
    }
  }

  foreach ($entry in $jsonSources) {
    $path = Resolve-DiagnosticPath (Join-Path $entry[0] $entry[1]) $roots
    if (!$path) { continue }
    $document = Read-DiagnosticJson $path $entry[2]
    Read-SecretFields $document $entry[2] ([IO.Path]::GetFileName($path) -eq 'keys.json')
    if ($entry[2] -eq 'APS credentials') { Remember-Credential $document.ApsWebClientSecret1 'APS credentials' }
  }

  $service = Resolve-DiagnosticPath (Join-Path $state 'service') $roots
  if ($service) {
    foreach ($item in Get-ChildItem -LiteralPath $service -Filter '*.context' -File -Force) {
      $path = Resolve-DiagnosticPath $item.FullName $roots
      if ($path) { Remember-Credential ([IO.File]::ReadAllText($path).Trim()) 'host context' }
    }
  }

  $secretDirectory = Join-Path $t3 'userdata\secrets'
  foreach ($path in Get-DiagnosticFiles $secretDirectory) {
    try { $bytes = [IO.File]::ReadAllBytes($path) }
    catch { throw 'Could not read a file in the T3 secret store.' }
    try {
      $raw = try { $utf8Strict.GetString($bytes).TrimStart([char]0xFEFF) } catch { $null }
      if ($raw -and $raw -notmatch '[\x00-\x08\x0E-\x1F]') {
        Remember-Credential $raw 'T3 secret store'
        Remember-Credential $raw.Trim() 'T3 secret store'
        if ($raw.TrimStart() -match '^[\[{"]') {
          # T3 also delivers arbitrary user files. JSON structure is a source of additional values.
          $document = try { ConvertFrom-Json -InputObject $raw -ErrorAction Stop } catch { $null }
          Read-SecretFields $document 'T3 secret store' $true
        }
      } else {
        Remember-Credential ($byteText.GetString($bytes)) 'T3 binary secret store'
        Remember-EncodedCredential ([Convert]::ToBase64String($bytes)) 'T3 binary secret store'
        $hex = [BitConverter]::ToString($bytes).Replace('-', '')
        Remember-Credential $hex 'T3 binary secret store'
        Remember-Credential $hex.ToLowerInvariant() 'T3 binary secret store'
      }
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
  }

  $aps = Resolve-DiagnosticPath (Join-Path $state 'aps-auth\tokens.json') $roots
  if ($aps) {
    Add-Type -AssemblyName System.Security
    foreach ($entry in (Read-DiagnosticJson $aps 'APS tokens').entries) {
      if (!$entry.protectedPayload) { continue }
      Remember-EncodedCredential $entry.protectedPayload 'APS protected token'
      $clear = $null
      try {
        $clear = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($entry.protectedPayload),
          $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        Read-SecretFields ($utf8Strict.GetString($clear) | ConvertFrom-Json -ErrorAction Stop) 'APS tokens'
      } catch { throw 'Could not decrypt or parse the APS tokens for the current Windows user.' }
      finally { if ($clear) { [Array]::Clear($clear, 0, $clear.Length) } }
    }
  }

  # Use only explicitly inventoried provider paths, even on older installations.
  $paths = @(
    foreach ($entry in @($manifest.codex) + @($manifest.claude)) {
      $engineHome = Get-InventoryPath $entry
      if (!$engineHome) { continue }
      foreach ($name in $engineFiles) { Get-OptionalInventoryFile $engineHome $name }
    }
    foreach ($entry in @($manifest.claudeConfigFiles)) { Get-InventoryPath $entry -File }
  )
  foreach ($path in $paths | Select-Object -Unique) {
    try { $raw = [IO.File]::ReadAllText($path) }
    catch { $credentialInventory.verified = $false; continue }
    if ([IO.Path]::GetFileName($path) -notin 'auth.json','.credentials.json') { $null = $engineConfigs.Add($path) }
    if ([IO.Path]::GetExtension($path) -eq '.toml') {
      foreach ($row in Get-CodexConfig $raw) {
        Read-EngineConfig $row.node $row.path
      }
    } else {
      try { $document = ConvertFrom-Json -InputObject $raw -ErrorAction Stop }
      catch { throw 'Could not read the engine settings or auth credential source as JSON.' }
      Read-SecretFields $document 'engine settings or auth'
      foreach ($property in $document.PSObject.Properties) {
        Read-EngineConfig $property.Value @($property.Name)
      }
    }
  }
  $names = @($engineVariables) + @($credentialVariables)
  if ($fixture) {
    $path = Resolve-DiagnosticPath (Join-Path $fixture 'engine-environment.json') @($fixture)
    if ($path) {
      $environment = Read-DiagnosticJson $path 'engine environment fixture'
      foreach ($variable in $environment) {
        if ($variable.name -in $names) { Remember-Credential $variable.value 'engine environment fixture' }
      }
    }
  } else {
    foreach ($name in $names) {
      foreach ($scope in 'Process','User','Machine') {
        Remember-Credential ([Environment]::GetEnvironmentVariable($name, $scope)) 'engine environment'
      }
    }
  }
}


if (!('PeDiagnostics.ExactSecrets' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace PeDiagnostics {
    public static class ExactSecrets {
        public const int MinimumLength = 8;
        // Keep only chunks necessary to render pixels. In particular, PNG text metadata is not evidence.
        public static byte[] PngImage(byte[] input) {
            byte[] signature = { 137, 80, 78, 71, 13, 10, 26, 10 };
            if (input.Length < 8) return null;
            for (int i = 0; i < 8; i++) if (input[i] != signature[i]) return null;
            using (var output = new MemoryStream()) {
                output.Write(signature, 0, 8);
                bool data = false;
                for (int at = 8; at <= input.Length - 12;) {
                    long size = ((long)input[at] << 24) + ((long)input[at + 1] << 16) + (input[at + 2] << 8) + input[at + 3];
                    if (size > input.Length - at - 12) return null;
                    string kind = Encoding.ASCII.GetString(input, at + 4, 4);
                    if (at == 8 && (kind != "IHDR" || size != 13)) return null;
                    if (kind == "IDAT") data = true;
                    if (kind == "IHDR" || kind == "PLTE" || kind == "tRNS" || kind == "IDAT" || kind == "IEND")
                        output.Write(input, at, (int)size + 12);
                    if (kind == "IEND") return data && size == 0 ? output.ToArray() : null;
                    at += (int)size + 12;
                }
            }
            return null;
        }
        static readonly Regex Escape = new Regex(@"(?:%[0-9a-fA-F]{2})+|\\(?:u[0-9a-fA-F]{4}|[\\/""rntbf])");
        static readonly Regex Base64 = new Regex(@"[A-Za-z0-9+/_-]{8,}={0,2}");
        static readonly Regex FoldedBase64 = new Regex(@"[A-Za-z0-9+/_-]+(?:[ \t\r\n]+[A-Za-z0-9+/_-]+)+[ \t\r\n]*={0,2}");

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);

        public static string RealPath(string path) {
            using (var file = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                if (file.IsInvalid) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 2 || error == 3) return null;
                    throw new Win32Exception(error);
                }
                var output = new StringBuilder(32768);
                uint size = GetFinalPathNameByHandle(file, output, (uint)output.Capacity, 0);
                if (size == 0 || size >= output.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
                string resolved = output.ToString();
                if (resolved.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + resolved.Substring(8);
                return resolved.StartsWith(@"\\?\", StringComparison.Ordinal) ? resolved.Substring(4) : resolved;
            }
        }

        static string Unescape(string value) {
            if (value[0] == '%') return Uri.UnescapeDataString(value);
            switch (value[1]) {
                case 'u': return ((char)Convert.ToInt32(value.Substring(2), 16)).ToString();
                case 'r': return "\r";
                case 'n': return "\n";
                case 't': return "\t";
                case 'b': return "\b";
                case 'f': return "\f";
                default: return value.Substring(1);
            }
        }

        public struct Hit {
            public int Start, End;
            public bool JsonNumber;
            public Hit(int start, int end, bool jsonNumber = false) { Start = start; End = end; JsonNumber = jsonNumber; }
        }

        static readonly Regex JsonNumber = new Regex(
            @"""(?:\\.|[^""\\\r\n])*""|[\[,:]\s*(?<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])");

        public static List<Hit> FindJsonText(string text, string[] known) {
            var hits = Find(text, known);
            if (hits.Count == 0) return hits;
            var numbers = new List<Group>();
            foreach (Match match in JsonNumber.Matches(text)) {
                var number = match.Groups["number"];
                if (number.Success) numbers.Add(number);
            }
            if (numbers.Count == 0) return hits;

            // Exclude bare JSON numbers from literal and encoded hits. Only a whole
            // token can be a numeric credential, and its replacement is a JSON string.
            hits.Sort((a, b) => a.Start.CompareTo(b.Start));
            var projected = new List<Hit>();
            int first = 0;
            foreach (var hit in hits) {
                while (first < numbers.Count && numbers[first].Index + numbers[first].Length <= hit.Start) first++;
                int cursor = hit.Start;
                for (int i = first; i < numbers.Count && numbers[i].Index < hit.End; i++) {
                    var number = numbers[i];
                    if (cursor < number.Index) projected.Add(new Hit(cursor, number.Index));
                    cursor = number.Index + number.Length;
                }
                if (cursor < hit.End) projected.Add(new Hit(cursor, hit.End));
            }
            var exact = new HashSet<string>(known, StringComparer.Ordinal);
            foreach (var number in numbers)
                if (exact.Contains(number.Value))
                    projected.Add(new Hit(number.Index, number.Index + number.Length, true));
            return projected;
        }

        sealed class View {
            public string Text;
            public List<Hit> Map;
            public View(string text, List<Hit> map = null) { Text = text; Map = map; }
            public Hit Span(int start, int end) {
                return Map == null ? new Hit(start, end) : new Hit(Map[start].Start, Map[end - 1].End);
            }
            public View Project(bool strip) {
                if (!strip && Text.IndexOfAny(new[] {'%', '\\'}) < 0) return this;
                var content = new StringBuilder(Text.Length);
                var map = new List<Hit>(Text.Length);
                int cursor = 0;
                Action<int> copy = i => {
                    if (!strip || !char.IsWhiteSpace(Text[i])) {
                        content.Append(Text[i]);
                        map.Add(Span(i, i + 1));
                    }
                };
                if (!strip) {
                    foreach (Match match in Escape.Matches(Text)) {
                        for (; cursor < match.Index; cursor++) copy(cursor);
                        var raw = Span(match.Index, match.Index + match.Length);
                        foreach (char ch in Unescape(match.Value)) { content.Append(ch); map.Add(raw); }
                        cursor += match.Length;
                    }
                }
                for (; cursor < Text.Length; cursor++) copy(cursor);
                return new View(content.ToString(), map);
            }
        }

        static bool ContainsKnown(string text, string[] known) {
            foreach (string secret in known)
                if (secret.Length >= MinimumLength && text.IndexOf(secret, StringComparison.Ordinal) >= 0) return true;
            return false;
        }

        static bool EncodedContains(string source, string[] known, int minimum) {
            string token = Regex.Replace(source, @"\s+", "").Replace('-', '+').Replace('_', '/').TrimEnd('=');
            if (token.Length * 3 / 4 < minimum) return false;
            // Decode the whole token. This finds a key at every byte alignment, including Basic user:key.
            // Try character offsets too, for excerpts of a larger encoded value.
            for (int offset = 0; offset < 4 && token.Length - offset >= 8; offset++) {
                string part = token.Substring(offset);
                if (part.Length % 4 == 1) part = part.Substring(0, part.Length - 1);
                try {
                    var bytes = Convert.FromBase64String(part.PadRight((part.Length + 3) / 4 * 4, '='));
                    var decoded = Encoding.UTF8.GetString(bytes);
                    string expanded = Escape.Replace(decoded, m => Unescape(m.Value));
                    if (ContainsKnown(decoded, known) || ContainsKnown(expanded, known) ||
                        ContainsKnown(Regex.Replace(expanded, @"\s+", ""), known) ||
                        (decoded.IndexOf('\uFFFD') >= 0 && ContainsKnown(Encoding.GetEncoding(28591).GetString(bytes), known)))
                        return true;
                } catch (FormatException) { }
            }
            return false;
        }

        public static List<Hit> Find(string text, string[] known) {
            var hits = new List<Hit>();
            if (known.Length == 0 || text.Length == 0) return hits;
            const int width = 1024 * 1024;
            if (text.Length > width) {
                for (int start = 0; start < text.Length; start += width - 128 * 1024)
                    foreach (var hit in Find(text.Substring(start, Math.Min(width, text.Length - start)), known))
                        hits.Add(new Hit(start + hit.Start, start + hit.End));
                return hits;
            }
            Action<View, string[]> search = (view, needles) => {
                foreach (string needle in needles) {
                    if (needle.Length < MinimumLength) continue;
                    int start = 0;
                    while ((start = view.Text.IndexOf(needle, start, StringComparison.Ordinal)) >= 0) {
                        hits.Add(view.Span(start, start + needle.Length));
                        start += needle.Length;
                    }
                }
            };
            var raw = new View(text);
            search(raw, known);
            var decoded = raw.Project(false);
            search(decoded, known);
            var twice = decoded.Project(false);
            search(twice, known);
            var compact = twice.Project(true);
            string[] stripped = Array.ConvertAll(known, value => Regex.Replace(value, @"\s+", ""));
            search(compact, stripped);
            int minimum = int.MaxValue;
            foreach (string value in known) if (value.Length >= MinimumLength) minimum = Math.Min(minimum, value.Length);
            var unfolded = FindUnfolded(twice.Text, known, minimum);
            foreach (var hit in unfolded) hits.Add(twice.Span(hit.Start, hit.End));
            // Run the folded detector on a view that already masks exact hits. A neighboring
            // ordinary word cannot make a standalone hit swallow the entire paragraph.
            var separated = new View(Mask(twice.Text, unfolded, true), twice.Map);
            foreach (Match token in FoldedBase64.Matches(separated.Text))
                if (token.Length * 3 / 4 >= minimum && EncodedContains(token.Value, known, minimum))
                    hits.Add(separated.Span(token.Index, token.Index + token.Length));
            return hits;
        }

        static List<Hit> FindUnfolded(string text, string[] known, int minimum) {
            var hits = new List<Hit>();
            foreach (Match token in Base64.Matches(text))
                if (token.Length * 3 / 4 >= minimum && EncodedContains(token.Value, known, minimum))
                    hits.Add(new Hit(token.Index, token.Index + token.Length));
            return hits;
        }

        public static List<Hit> FindPatterns(string text, Regex token, Regex run, Regex pair,
                                                     Func<string, bool> entropy, Func<string, string, bool, bool> field) {
            var view = new View(text).Project(false);
            var hits = new List<Hit>();
            foreach (Match match in token.Matches(view.Text))
                hits.Add(view.Span(match.Index, match.Index + match.Length));
            var joined = new StringBuilder();
            var map = new List<Hit>();
            int cursor = 0;
            foreach (Match gap in Regex.Matches(view.Text, @"\r?\n[ \t]+")) {
                for (; cursor < gap.Index; cursor++) { joined.Append(view.Text[cursor]); map.Add(view.Span(cursor, cursor + 1)); }
                cursor += gap.Length;
            }
            if (cursor > 0) {
                for (; cursor < view.Text.Length; cursor++) { joined.Append(view.Text[cursor]); map.Add(view.Span(cursor, cursor + 1)); }
                var continued = new View(joined.ToString(), map);
                foreach (Match match in token.Matches(continued.Text))
                    hits.Add(continued.Span(match.Index, match.Index + match.Length));
            }
            foreach (Match match in run.Matches(view.Text)) {
                int end = match.Index + match.Length;
                if (!Regex.IsMatch(view.Text.Substring(end, Math.Min(64, view.Text.Length - end)),
                                   @"^[""']?[ \t]*[:=]") && entropy(match.Value))
                    hits.Add(view.Span(match.Index, end));
            }
            foreach (Match match in pair.Matches(view.Text)) {
                var quoted = match.Groups["quoted"];
                var value = quoted.Success ? quoted : match.Groups["value"];
                if (value.Length > 0 && field(match.Groups["name"].Value, value.Value, quoted.Success))
                    hits.Add(view.Span(value.Index, value.Index + value.Length));
            }
            return hits;
        }

        public static string Mask(string text, List<Hit> hits, bool fixedWidth) {
            if (hits.Count == 0) return text;
            hits.Sort((a, b) => a.Start.CompareTo(b.Start));
            var result = new StringBuilder(text.Length);
            int cursor = 0;
            for (int i = 0; i < hits.Count; i++) {
                int start = hits[i].Start, end = hits[i].End;
                bool jsonNumber = hits[i].JsonNumber;
                while (i + 1 < hits.Count && hits[i + 1].Start < end) end = Math.Max(end, hits[++i].End);
                result.Append(text, cursor, start - cursor);
                if (fixedWidth) result.Append('*', end - start);
                else if (jsonNumber) result.Append("\"<redacted>\"");
                else result.Append("<redacted>");
                cursor = end;
            }
            return result.Append(text, cursor, text.Length - cursor).ToString();
        }


    }
}
'@
}
