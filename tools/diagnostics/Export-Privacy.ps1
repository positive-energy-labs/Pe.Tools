# The collector masks values. The publication check independently recognizes suspect fields.
$credentialNames = '^(?:.*\.context|.*\.(?:pfx|p12|pem|key|kdbx)|id_(?:rsa|ed25519|ecdsa)|\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|\.?(?:auth|credentials?|tokens?|providers|keys|secrets?|access|credential[-_]?store|login[-_]?data)(?:\.(?:json|jsonl|toml|yaml|yml|db|sqlite|dat))?|aps-auth|keychains?|\.ssh|\.aws|\.azure|gcloud|secrets\.json\.bak)(?:[.~]\d+|\.bak)?$'
$credentialKey = '[\w.-]*(?:secret|token|key|password|passwd|credential|auth(?!or(?!iz))|cookie|passphrase|host[_-]?context|pe[-_]context|pe[-_]page[-_]load|sharedaccesssignature)[\w.-]*'
$exactSecretName = '^(?:password|passwd|secret|apikey|token|accesstoken|refreshtoken|sessiontoken|bearertoken|clientsecret|accountkey|secretaccesskey|authorization|cookie|setcookie|passphrase|hostcontext|pecontext|pepageload|sharedaccesssignature)$'
$providerPrefix = '(?:sk-(?:ant-|proj-|svcacct-)?|llx-|phc_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|npm_|glpat-|pypi-)'
$wrappedPrefix = '(?:' + $providerPrefix + '|AKIA|ASIA)'
$credentialPatterns = @(
  ('(?im)' + $wrappedPrefix + '[a-z0-9_-]{0,15}[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?:[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?=[ \t]*(?:\||\r?$)))*'),
  ('(?im)' + $providerPrefix + '[a-z0-9_-]{16,}(?:[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?=[ \t]*(?:\||\r?$)))*'),
  '(?i)(?<=\bAuthorization:[ \t]*(?:\r?\n[ \t]+)?(?:Basic|Bearer)(?:[ \t]+|\r?\n[ \t]+))[A-Za-z0-9+/_.=-]+',
  '(?m)(?:iVBORw0KGgo|/9j/|R0lGOD)[A-Za-z0-9+/]*(?:(?:[ \t]+|[ \t]*\r?\n[ \t]+)[A-Za-z0-9+/]{8,})*={0,2}',
  '(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])',
  '\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}',
  '(?s)-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY)-----.*?-----END (?:[A-Z0-9 ]*PRIVATE KEY)-----',
  '(?i)(?<=\bBearer[ \t]+)[A-Za-z0-9._+/=-]{8,}',
  '(?i)(?<=https?://)[^/\s:@]+:[^/\s@]+(?=@)',
  '(?i)(?<=\b(?:encodedcommand|encodedarguments|timinginput)[ \t]+["'']?)[A-Za-z0-9+/=]+'
)
$fieldStart = '(?i)(?<![\w.-])(?<prefix>(?:(?<name>' + $credentialKey + ')(?:\\?["''])?[ \t]*[:=][ \t]*|--?(?<name>' + $credentialKey + ')[ \t]+))'
# Each quoted form has its own closing token. An escape inside embedded JSON takes three slashes.
$collectFields = [regex]($fieldStart + '(?:(?<open>\\")(?<value>(?:\\{3}"|\\\\|[^"\\\r\n]|\\(?!"))*)(?<close>\\")|(?<open>")(?<value>(?:\\.|[^"\\\r\n])*)(?<close>")|(?<open>'')(?<value>[^''\r\n]*)(?<close>'')|(?![\[{])(?<value>(?:(?:Basic|Bearer)[ \t]+)?[^\s"''\\<>,;}\]]+))')
$cookieHeader = [regex]'(?i)(?<![\w.-])(?<prefix>(?:Set-Cookie|Cookie)[ \t]*:[ \t]*)(?!["''\\<\s])[^\r\n]+'

# The audit works on decoded, rejoined text and lexes fields and tokens separately from collection.
$auditPair = [regex]'(?i)(?<![\w.-])(?:(?<name>[\w.-]+)(?<quotedName>["'']?)[ \t]*[:=][ \t]*|--?(?<name>[\w.-]+)[ \t]+)(?:"(?<quoted>(?:\\.|[^"\\\r\n])*)"|''(?<quoted>[^''\r\n]*)''|(?<value>[^\s"''<>,;}\]]+))'
$auditSensitiveName = [regex]'(?i)secret|token|key|passw(?:or)?d|credential|auth(?!or(?!iz))|cookie|passphrase|hostcontext|pecontext|pepageload|sharedaccesssignature'
$auditToken = [regex]'(?ix)(?:(?:sk(?:-ant|-proj|-svcacct)?-|(?:llx|glpat|pypi)-|(?:phc|npm|github_pat|gh[pousr])_|xox[baprs]-|AIza)[\w-]{12,}| (?:AKIA|ASIA)[A-Z0-9]{16}\b | eyJ[\w-]{6,}\.[\w-]{8,}\.[\w-]{8,} | https?://[^\s:/@<>]+:[^\s/@<>]+@ | \bBearer[ \t]+[\w.+/=-]{8,} | \b(?:encodedcommand|encodedarguments|timinginput)\s+["'']?[A-Za-z0-9+/=]+ | -----BEGIN [A-Z0-9 ]*PRIVATE\ KEY-----)'
$entropyRun = [regex]'(?<![A-Za-z0-9_+/-])[A-Za-z0-9_+/-]{32,}(?![A-Za-z0-9_+/-])(?:={1,2}(?![A-Za-z0-9_+/-]))?(?!(?:\\?["''])?[ \t]*[:=])'
$auditRun = [regex]'[A-Za-z0-9_+/-]{32,}'
$fieldDelimiter = [regex]'\G["'']?[ \t]*(?::|=[ \t]*(?=[^=\s]))'

function Test-SecretValue([string]$name, [string]$value, [bool]$quoted) {
  if (!$value -or $value -match '^(?:<redacted>|\\u003credacted\\u003e)$') { return $false }
  $exact = ($name -replace '[._-]', '') -match $exactSecretName
  if ($exact) { return $true }
  if ($value -match '^(?:true|false|null|[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?)$') { return $false }
  if ($value -match '^[a-z]+(?:-[a-z]+)+$' -and $name -match '(?i)(?:status|state|mode)$') { return $false }
  if ($value -match '^(?:[a-z]:)?[\w .()/\\-]+\.[a-z][a-z0-9]{0,7}$') { return $false }
  return $value.Length -ge 16
}

function Test-HighEntropy([string]$value) {
  if ($value -match '^(?:[0-9a-f]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$') { return $false }
  $counts = [int[]]::new(128)
  foreach ($char in $value.ToCharArray()) { $counts[[int]$char]++ }
  $entropy = 0.0
  foreach ($count in $counts) {
    if ($count -eq 0) { continue }
    $fraction = $count / $value.Length
    $entropy -= $fraction * [Math]::Log($fraction, 2)
  }
  return $entropy -ge 4.3
}
$knownValues = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$inventoryNotes = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$utf8Strict = [Text.UTF8Encoding]::new($false, $true)
$byteText = [Text.Encoding]::GetEncoding(28591)

function Test-CredentialPath([string]$path) {
  foreach ($part in ($path -split '[/\\]')) { if ($part -match $credentialNames) { return $true } }
  return $false
}

function Remember-Credential([string]$value, [string]$source) {
  if ([string]::IsNullOrWhiteSpace($value)) { return }
  if ($value.Length -lt [PeDiagnostics.ExactSecrets]::MinimumLength -or $value -ceq '<redacted>') {
    $null = $inventoryNotes.Add("Skipped a short or previously masked value from $source.")
    return
  }
  $null = $knownValues.Add($value)
}

function Mask-Known([string]$text) {
  # Keep JSON numbers valid when replacing an exact registered value with a string.
  if ($knownValues | Where-Object { $_ -match '^-?\d' } | Select-Object -First 1) {
    $text = [regex]::Replace($text, '"(?:\\.|[^"\\])*"|(?<prefix>[\[,:]\s*)(?<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])', [Text.RegularExpressions.MatchEvaluator]{
      param($match)
      $number = $match.Groups['number']
      if ($number.Success -and $knownValues.Contains($number.Value)) {
        return $match.Groups['prefix'].Value + '"<redacted>"'
      }
      return $match.Value
    })
  }
  [PeDiagnostics.ExactSecrets]::Mask($text, [PeDiagnostics.ExactSecrets]::Find($text, [string[]]@($knownValues)), $false)
}

function Test-Known([string]$text) {
  [PeDiagnostics.ExactSecrets]::Find($text, [string[]]@($knownValues)).Count -gt 0
}

function Redact([string]$text) {
  $text = Mask-Known $text
  foreach ($pattern in $credentialPatterns) { $text = [regex]::Replace($text, $pattern, '<redacted>') }
  $text = $cookieHeader.Replace($text, '${prefix}<redacted>')
  $text = $collectFields.Replace($text, [Text.RegularExpressions.MatchEvaluator]{
    param($match)
    $value = $match.Groups['value']
    if (!(Test-SecretValue $match.Groups['name'].Value $value.Value $match.Groups['open'].Success)) { return $match.Value }
    return $match.Groups['prefix'].Value + $match.Groups['open'].Value + '<redacted>' + $match.Groups['close'].Value
  })
  $text = $entropyRun.Replace($text, [Text.RegularExpressions.MatchEvaluator]{
    param($match)
    if (Test-HighEntropy $match.Value) { '<redacted>' } else { $match.Value }
  })
  return $text
}

function Repair-Unknown([string]$text, [bool]$opaque = $false) {
  $never = [regex]'(?!)'
  $hits = [PeDiagnostics.ExactSecrets]::FindPatterns(
    $text, $auditToken, $(if ($opaque) { $never } else { $auditRun }),
    $(if ($opaque) { $never } else { $auditPair }),
    [Func[string,bool]]{ param($value) Test-HighEntropy $value },
    [Func[string,string,bool,bool]]{
      param($name,$value,$quoted)
      $auditSensitiveName.IsMatch(($name -replace '[._-]', '')) -and
        ($quoted -or $value -notmatch '^[\[{]') -and (Test-SecretValue $name $value $quoted)
    })
  [PeDiagnostics.ExactSecrets]::Mask($text, $hits, $opaque)
}

function Protect-ExportText([string]$text, [switch]$Opaque) {
  $masked = if ($Opaque) { Mask-Known $text } else { Redact $text }
  $safe = Repair-Unknown $masked $Opaque
  if ($safe -cne $masked) { $null = $privacyRepairs.Add('Privacy check repaired a pattern miss before staging.') }
  $safe
}
$privacyRepairs = [Collections.Generic.HashSet[string]]::new()

function Read-Chunk([IO.Stream]$stream, [byte[]]$bytes, [int]$offset, [int]$count) {
  $total = 0
  while ($total -lt $count) {
    $read = $stream.Read($bytes, $offset + $total, $count - $total)
    if (!$read) { break }
    $total += $read
  }
  return $total
}

function Get-TextEncoding([byte[]]$sample, [int]$length) {
  if ($length -ge 2) {
    if ($sample[0] -eq 255 -and $sample[1] -eq 254) { return [Text.Encoding]::Unicode }
    if ($sample[0] -eq 254 -and $sample[1] -eq 255) { return [Text.Encoding]::BigEndianUnicode }
    if ($length -ge 3 -and $sample[0] -eq 239 -and $sample[1] -eq 187 -and $sample[2] -eq 191) {
      return [Text.Encoding]::UTF8
    }
    $sampleText = $byteText.GetString($sample, 0, $length)
    if ($sampleText -match '^(?:[\x09\x0a\x0d\x20-\x7e]\x00){4}') { return [Text.Encoding]::Unicode }
    if ($sampleText -match '^(?:\x00[\x09\x0a\x0d\x20-\x7e]){4}') { return [Text.Encoding]::BigEndianUnicode }
    if ($sampleText -match '[\x00-\x08\x0b\x0c\x0e-\x1f]') { return $null }
  }
  try {
    # Flush false allows an incomplete UTF-8 character at the end of the sample.
    $null = $utf8Strict.GetDecoder().GetCharCount($sample, 0, $length, $false)
    return [Text.Encoding]::UTF8
  } catch [Text.DecoderFallbackException] {
    return [Text.Encoding]::GetEncoding(1252)
  }
}

function Assert-CleanContent([IO.Stream]$stream, [int]$depth = 0) {
  if ($depth -gt 4) { throw 'Diagnostics privacy check refused a deeply nested archive.' }
  $prefix = New-Object byte[] 4
  $length = Read-Chunk $stream $prefix 0 $prefix.Length
  if ($length -eq 4 -and $prefix[0] -eq 80 -and $prefix[1] -eq 75 -and $prefix[2] -in 3,5,7) {
    $archiveBytes = [IO.MemoryStream]::new()
    try {
      $archiveBytes.Write($prefix, 0, $length)
      $buffer = New-Object byte[] 65536
      while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($archiveBytes.Length + $read -gt $MaxBinaryBytes) { throw 'Diagnostics privacy check exceeded the archive size limit.' }
        $archiveBytes.Write($buffer, 0, $read)
      }
      $archiveBytes.Position = 0
      $archive = [IO.Compression.ZipArchive]::new($archiveBytes, [IO.Compression.ZipArchiveMode]::Read)
      try { Assert-CleanZipEntries $archive ($depth + 1) $MaxBinaryBytes } finally { $archive.Dispose() }
    } finally { $archiveBytes.Dispose() }
    return
  }

  # Scan opaque files too. Keep overlap for credentials straddling a block, including UTF-16.
  $block = New-Object byte[] (1MB + 16KB)
  [Array]::Copy($prefix, $block, $length)
  $carry = $length
  while ($true) {
    $read = Read-Chunk $stream $block $carry ($block.Length - $carry)
    $used = $carry + $read
    if (!$used) { break }
    $singleByte = $byteText.GetString($block, 0, $used)
    $utf8 = [Text.Encoding]::UTF8.GetString($block, 0, $used)
    if ((Test-Known $singleByte) -or ($utf8 -cne $singleByte -and (Test-Known $utf8))) {
      throw 'Diagnostics privacy check found credential material in staged content.'
    }
    $even = $used - ($used % 2)
    foreach ($encoding in [Text.Encoding]::Unicode, [Text.Encoding]::BigEndianUnicode) {
      if ((Test-Known ($encoding.GetString($block, 0, $even))) -or
          ($used -gt 2 -and (Test-Known ($encoding.GetString($block, 1, $even - 2))))) {
        throw 'Diagnostics privacy check found credential material in staged content.'
      }
    }
    if ($read -lt $block.Length - $carry) { break }
    $carry = 16KB
    [Array]::Copy($block, $used - $carry, $block, 0, $carry)
  }
}

function Assert-CleanZipEntries([IO.Compression.ZipArchive]$archive, [int]$depth, [long]$limit) {
  $expanded = 0L
  foreach ($entry in $archive.Entries) {
    $expanded += $entry.Length
    if ($expanded -gt $limit) { throw 'Diagnostics privacy check exceeded the expanded archive size limit.' }
    if (Test-Known $entry.FullName) {
      throw 'Diagnostics privacy check found credential material in an archive name.'
    }
    $stream = $entry.Open()
    try { Assert-CleanContent $stream $depth } finally { $stream.Dispose() }
  }
}

function Assert-CleanArchive([string]$path) {
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($path)
  # The outer archive is built from already bounded inputs. Apply decompression limits to attachments.
  try { Assert-CleanZipEntries $archive 0 ([long]::MaxValue) } finally { $archive.Dispose() }
}
