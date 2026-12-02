# Source inventory. Credential files are parsed in memory and never included as archive entries.
function Import-DiagnosticSecrets([string]$state, [string]$user, [string]$firm, [string]$fixture) {
  $engineVariables = 'OPENAI_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','LLAMA_CLOUD_API_KEY',
    'PE_GATEWAY_API_KEY','PE_GATEWAY_TOKEN','GATEWAY_API_KEY','GATEWAY_TOKEN'
  $files = @(
    (Join-Path $state 'keys.json'), (Join-Path $state 'Agent\keys.json'), (Join-Path $firm 'keys.json'),
    (Join-Path $state 'agent-inference.json'), (Join-Path $firm 'Settings\agent-inference.json'),
    (Join-Path $state 'inference-endpoint.json'), (Join-Path $state 't3\userdata\settings.json'),
    (Join-Path $state 'service\host.json'),
    (Join-Path $user '.codex\auth.json'), (Join-Path $user '.claude\.credentials.json')
  )
  foreach ($directory in 't3-provider-homes','codex-endpoints','t3\codex','t3\claude') {
    $files += @(Get-ChildItem -LiteralPath (Join-Path $state $directory) -File -Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object Name -in 'auth.json','.credentials.json','pea-settings.json' | ForEach-Object FullName)
  }
  function Read-SecretFields($node, [bool]$everything = $false) {
    if ($node -is [array]) {
      foreach ($entry in $node) { Read-SecretFields $entry $everything }
    } elseif ($node -is [pscustomobject]) {
      if ($node.sensitive -eq $true -or $node.name -in $engineVariables) {
        # The gateway route writes this public placeholder for Claude.
        if (!($node.name -eq 'ANTHROPIC_AUTH_TOKEN' -and $node.value -ceq 'x')) { Remember-Credential $node.value }
      }
      foreach ($property in $node.PSObject.Properties) {
        $private = $everything -or $property.Name -in $engineVariables -or
          $property.Name -in 'key','accessKey','accountKey','clientAssertion','sharedAccessSignature' -or
          $property.Name -match '(?i)(?:secret|token|password|passwd|api[-_.]?key|credential|authorization|cookie)$'
        if ($property.Value -is [string]) {
          if (!$everything -and $property.Name -eq 'credential' -and $property.Value -in 'subscription','gateway-key','personal-key','firm-key') { continue }
          if ($private -and !($property.Name -eq 'ANTHROPIC_AUTH_TOKEN' -and $property.Value -ceq 'x')) {
            Remember-Credential $property.Value
            if ($property.Name -eq 'authorization' -and $property.Value -match '^Bearer\s+(.+)$') {
              Remember-Credential $Matches[1]
            }
          } elseif ($property.Name -in 'gateway','url','baseUrl') {
            $uri = $null
            if ([uri]::TryCreate($property.Value, [UriKind]::Absolute, [ref]$uri) -and $uri.UserInfo.Contains(':')) {
              Remember-Credential ([uri]::UnescapeDataString(($uri.UserInfo -split ':',2)[1]))
            }
          }
        } else { Read-SecretFields $property.Value $private }
      }
    }
  }
  foreach ($path in $files | Select-Object -Unique) {
    if (![IO.File]::Exists($path)) { continue }
    try { $document = [IO.File]::ReadAllText($path) | ConvertFrom-Json -ErrorAction Stop }
    catch { throw 'A diagnostic credential source could not be read as JSON.' }
    Read-SecretFields $document ([IO.Path]::GetFileName($path) -eq 'keys.json')
  }
  foreach ($path in Get-ChildItem -LiteralPath (Join-Path $state 'service') -Filter '*.context' -File -Force -ErrorAction SilentlyContinue) {
    Remember-Credential ([IO.File]::ReadAllText($path.FullName).Trim())
  }
  if ($fixture) {
    $path = Join-Path $fixture 'engine-environment.json'
    if ([IO.File]::Exists($path)) {
      Read-SecretFields ([IO.File]::ReadAllText($path) | ConvertFrom-Json -ErrorAction Stop)
    }
  } else {
    foreach ($name in $engineVariables) {
      foreach ($scope in 'Process','User','Machine') {
        $value = [Environment]::GetEnvironmentVariable($name, $scope)
        if (!($name -eq 'ANTHROPIC_AUTH_TOKEN' -and $value -ceq 'x')) { Remember-Credential $value }
      }
    }
  }
}

if (!('PeDiagnostics.ExactSecrets' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;

namespace PeDiagnostics {
    public static class ExactSecrets {
        static readonly Regex Escape = new Regex(@"(?:%[0-9a-fA-F]{2})+|\\(?:u[0-9a-fA-F]{4}|[\\/""rntbf])");
        static readonly Regex Base64 = new Regex(@"[A-Za-z0-9+/_-]{8,}(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/_-]{2,})*={0,2}");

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

        static bool EncodedContains(string source, string[] known) {
            string token = Regex.Replace(source, @"\s+", "").Replace('-', '+').Replace('_', '/').TrimEnd('=');
            // Decode the whole token. This finds a key at every byte alignment, including Basic user:key.
            // Try character offsets too, for excerpts of a larger encoded value.
            for (int offset = 0; offset < 4 && token.Length - offset >= 8; offset++) {
                string part = token.Substring(offset);
                if (part.Length % 4 == 1) part = part.Substring(0, part.Length - 1);
                try {
                    var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(part.PadRight((part.Length + 3) / 4 * 4, '=')));
                    string expanded = Escape.Replace(decoded, m => Unescape(m.Value));
                    if (ContainsKnown(decoded, known) || ContainsKnown(expanded, known) ||
                        ContainsKnown(Regex.Replace(expanded, @"\s+", ""), known))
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
            string[] shortEncoded = Array.ConvertAll(
                Array.FindAll(known, value => Encoding.UTF8.GetByteCount(value) < 6),
                value => Convert.ToBase64String(Encoding.UTF8.GetBytes(value)));
            search(compact, shortEncoded);
            foreach (Match token in Base64.Matches(twice.Text)) {
                if (EncodedContains(token.Value, known)) hits.Add(twice.Span(token.Index, token.Index + token.Length));
                else if (token.Value.IndexOf('\n') >= 0)
                    foreach (Match line in Regex.Matches(token.Value, @"[A-Za-z0-9+/_-]{8,}={0,2}"))
                        if (EncodedContains(line.Value, known))
                            hits.Add(twice.Span(token.Index + line.Index, token.Index + line.Index + line.Length));
            }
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
