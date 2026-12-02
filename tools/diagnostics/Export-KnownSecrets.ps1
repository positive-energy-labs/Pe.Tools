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

function Get-DiagnosticFiles([string]$directory, [string[]]$roots, [string[]]$names) {
  $pending = [Collections.Generic.Queue[string]]::new()
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $pending.Enqueue($directory)
  while ($pending.Count) {
    $safe = Resolve-DiagnosticPath $pending.Dequeue() $roots
    if (!$safe -or ![IO.Directory]::Exists($safe) -or !$seen.Add($safe)) { continue }
    foreach ($item in Get-ChildItem -LiteralPath $safe -Force) {
      if ($item.PSIsContainer) { $pending.Enqueue($item.FullName); continue }
      if (!$names -or $item.Name -in $names) { Resolve-DiagnosticPath $item.FullName $roots }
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
  $rows = '(?m)^[ \t]*(?:\[\[?[ \t]*(?<table>' + $tomlKey + ')[ \t]*\]\]?[ \t]*(?:#[^\r\n]*)?|(?<name>' +
    $tomlKey + ')[ \t]*=[ \t]*(?<value>(?:' + $tomlText + ')[^\r\n]*|[^\r\n]*))'
  foreach ($row in [regex]::Matches($text, $rows)) {
    if ($row.Groups['table'].Success) {
      $table = $row.Groups['table'].Value
    } else {
      [pscustomobject]@{ table = $table; name = $row.Groups['name'].Value; value = $row.Groups['value'].Value }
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

function Expand-DiagnosticEngineHome([string]$value, [string]$user, [string]$cwd, [switch]$ExpandTilde) {
  $value = $value.Trim()
  if (!$value) { return }
  if ($ExpandTilde -and $value -eq '~') { return $user }
  if ($ExpandTilde -and $value -match '^~[/\\]') { return (Join-Path $user $value.Substring(2)) }
  if ([IO.Path]::IsPathRooted($value)) { return $value }
  Join-Path $cwd $value
}

function Get-Base64Url([string]$text) {
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)).TrimEnd('=').Replace('+','-').Replace('/','_')
}

function Get-ProviderHomeVariable($provider, [string]$id, [string]$name, $storedVariables) {
  $variable = $provider.environment | Where-Object { $_.name -eq $name -and $_.value -is [string] } | Select-Object -Last 1
  if ($variable.sensitive -and $variable.valueRedacted) {
    # settingsSecrets.ts uses the original instance id and environment variable spelling.
    $storedVariables[('provider-env-{0}-{1}.bin' -f (Get-Base64Url $id), (Get-Base64Url $variable.name))]
  } else { $variable.value }
}

function Import-DiagnosticSecrets([string]$state, [string]$user, [string]$firm, [string]$fixture) {
  $engineVariables = 'OPENAI_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN',
    'LLAMA_CLOUD_API_KEY','PE_GATEWAY_API_KEY','PE_GATEWAY_TOKEN','GATEWAY_API_KEY','GATEWAY_TOKEN'
  $product = Split-Path $state
  $roots = @($product, $user, $firm)
  $t3 = Join-Path $state 't3'
  $settings = $null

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
    @($firm, 'keys.json', 'firm keys'),
    @($state, 'agent-inference.json', 'gateway settings'),
    @($firm, 'Settings\agent-inference.json', 'firm gateway settings'),
    @($state, 'inference-endpoint.json', 'inference endpoint'),
    @($t3, 'userdata\settings.json', 'T3 settings'),
    @($state, 'service\host.json', 'host service'),
    @($state, 'aps-auth\credentials.json', 'APS credentials')
  )
  foreach ($entry in $jsonSources) {
    $path = Resolve-DiagnosticPath (Join-Path $entry[0] $entry[1]) $roots
    if (!$path) { continue }
    $document = Read-DiagnosticJson $path $entry[2]
    Read-SecretFields $document $entry[2] ([IO.Path]::GetFileName($path) -eq 'keys.json')
    if ($entry[2] -eq 'T3 settings') { $settings = $document }
  }

  $service = Resolve-DiagnosticPath (Join-Path $state 'service') $roots
  if ($service) {
    foreach ($item in Get-ChildItem -LiteralPath $service -Filter '*.context' -File -Force) {
      $path = Resolve-DiagnosticPath $item.FullName $roots
      if ($path) { Remember-Credential ([IO.File]::ReadAllText($path).Trim()) 'host context' }
    }
  }

  $secretDirectory = Join-Path $t3 'userdata\secrets'
  $storedVariables = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
  foreach ($path in Get-DiagnosticFiles $secretDirectory $roots) {
    try { $bytes = [IO.File]::ReadAllBytes($path) }
    catch { throw 'Could not read a file in the T3 secret store.' }
    try {
      $raw = try { $utf8Strict.GetString($bytes).TrimStart([char]0xFEFF) } catch { $null }
      if ($raw -and $raw -notmatch '[\x00-\x08\x0E-\x1F]') {
        $filename = [IO.Path]::GetFileName($path)
        if ($filename -clike 'provider-env-*.bin') { $storedVariables[$filename] = $raw }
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

  # Follow the pinned engine's CodexHomeLayout and ClaudeHome loader. Sidecar sets both isolated defaults.
  $codexHomes = @((Join-Path $user '.codex'), (Join-Path $t3 'codex'))
  $claudeHomes = @((Join-Path $user '.claude'), (Join-Path $t3 'claude'))
  # The installed supervisor starts Pe.Host in the executable's directory. T3 inherits that cwd.
  $engineCwd = Join-Path $product 'bin\host'
  foreach ($entry in $settings.providerInstances.PSObject.Properties) {
    $provider = $entry.Value
    $engineHome = Expand-DiagnosticEngineHome ([string]$provider.config.homePath) $user $engineCwd -ExpandTilde
    # T3 merges instance env first, expanding its home variables and ignoring unresolved references.
    if ($provider.driver -eq 'codex') {
      if (!$engineHome) {
        $configured = Get-ProviderHomeVariable $provider $entry.Name 'CODEX_HOME' $storedVariables
        $engineHome = Expand-DiagnosticEngineHome ([string]$configured) $user $engineCwd -ExpandTilde
      }
      if ($engineHome) { $codexHomes += $engineHome }
      $shadow = Expand-DiagnosticEngineHome ([string]$provider.config.shadowHomePath) $user $engineCwd -ExpandTilde
      if ($shadow) { $codexHomes += $shadow }
    }
    if ($provider.driver -eq 'claudeAgent') {
      if (!$engineHome) {
        $configured = Get-ProviderHomeVariable $provider $entry.Name 'CLAUDE_CONFIG_DIR' $storedVariables
        $engineHome = Expand-DiagnosticEngineHome ([string]$configured) $user $engineCwd -ExpandTilde
      }
      if ($engineHome) { $claudeHomes += $engineHome }
    }
  }

  $engineFiles = 'auth.json','.credentials.json','pea-settings.json','settings.json','settings.local.json','config.toml'
  $paths = @(
    foreach ($engineHome in $codexHomes + $claudeHomes) {
      foreach ($name in $engineFiles) { Resolve-DiagnosticPath ([IO.Path]::Combine($engineHome, $name)) $roots }
    }
    foreach ($directory in 't3-provider-homes','codex-endpoints') {
      Get-DiagnosticFiles (Join-Path $state $directory) $roots $engineFiles
    }
    Resolve-DiagnosticPath (Join-Path $user '.claude.json') $roots
  )
  foreach ($path in $paths | Select-Object -Unique) {
    if ([IO.Path]::GetFileName($path) -notin 'auth.json','.credentials.json') { $null = $engineConfigs.Add($path) }
    if ([IO.Path]::GetExtension($path) -eq '.toml') {
      foreach ($entry in Get-CodexTomlSettings ([IO.File]::ReadAllText($path))) {
        $qualifiedName = (@($entry.table, $entry.name) | Where-Object { $_ }) -join '.'
        if ($qualifiedName -cmatch '^(?:mcp_servers|"mcp_servers"|''mcp_servers'')[ \t]*\..+?\.[ \t]*(?:env|"env"|''env'')(?:[ \t]*\.|$)') {
          foreach ($value in Get-CodexTomlStrings $entry.value) { Remember-Credential $value 'Codex MCP environment' }
        }
      }
    } else {
      $document = Read-DiagnosticJson $path 'engine settings or auth'
      Read-SecretFields $document 'engine settings or auth'
      Read-SecretFields $document.env 'Claude settings environment' $true
    }
  }
  if ($fixture) {
    $path = Resolve-DiagnosticPath (Join-Path $fixture 'engine-environment.json') @($fixture)
    if ($path) { Read-SecretFields (Read-DiagnosticJson $path 'engine environment fixture') 'engine environment' }
  } else {
    foreach ($name in $engineVariables) {
      foreach ($scope in 'Process','User','Machine') {
        $value = [Environment]::GetEnvironmentVariable($name, $scope)
        if (!($name -eq 'ANTHROPIC_AUTH_TOKEN' -and $value -ceq 'x')) { Remember-Credential $value "engine variable $name" }
      }
    }
  }
}


if (!('PeDiagnostics.ExactSecrets' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace PeDiagnostics {
    public static class ExactSecrets {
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
            public Hit(int start, int end) { Start = start; End = end; }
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
                if (text.IndexOf(secret, StringComparison.Ordinal) >= 0) return true;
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
                    if (needle.Length == 0) continue;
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
            foreach (string value in known) minimum = Math.Min(minimum, value.Length);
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
                while (i + 1 < hits.Count && hits[i + 1].Start < end) end = Math.Max(end, hits[++i].End);
                result.Append(text, cursor, start - cursor);
                if (fixedWidth) result.Append('*', end - start);
                else result.Append("<redacted>");
                cursor = end;
            }
            return result.Append(text, cursor, text.Length - cursor).ToString();
        }

        public static void MaskBytes(byte[] data, int length, string[] known) {
            if (known.Length == 0) return;
            var latin = Encoding.GetEncoding(28591);
            string text = latin.GetString(data, 0, length);
            var hits = Find(text, known);
            foreach (string value in known) {
                string utf8 = latin.GetString(Encoding.UTF8.GetBytes(value));
                for (int start = 0; (start = text.IndexOf(utf8, start, StringComparison.Ordinal)) >= 0; start += utf8.Length)
                    hits.Add(new Hit(start, start + utf8.Length));
            }
            foreach (var encoding in new[] { Encoding.Unicode, Encoding.BigEndianUnicode }) {
                for (int offset = 0; offset < 2 && offset < length; offset++) {
                    int even = (length - offset) & ~1;
                    foreach (var hit in Find(encoding.GetString(data, offset, even), known))
                        hits.Add(new Hit(offset + hit.Start * 2, offset + hit.End * 2));
                }
            }
            foreach (var hit in hits)
                for (int i = hit.Start; i < hit.End; i++) data[i] = (byte)'*';
        }
    }
}
'@
}
