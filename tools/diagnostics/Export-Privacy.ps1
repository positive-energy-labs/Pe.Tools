# The collector masks values. The publication check independently recognizes suspect fields.
$credentialNames = '^(?:.*\.context|.*\.(?:pfx|p12|pem|key|kdbx)|id_(?:rsa|ed25519|ecdsa)|\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|\.?(?:auth|credentials?|tokens?|providers|keys|secrets?|access|credential[-_]?store|login[-_]?data)(?:\.(?:json|jsonl|toml|yaml|yml|db|sqlite|dat))?|aps-auth|keychains?|\.ssh|\.aws|\.azure|gcloud|secrets\.json\.bak)(?:[.~]\d+|\.bak)?$'
$credentialKey = '[\w.-]*(?:secret|token|key|password|passwd|credential|auth(?!or(?!iz))|cookie|passphrase|host[_-]?context|pe[-_]context|pe[-_]page[-_]load|sharedaccesssignature)[\w.-]*'
$exactSecretName = '^(?:password|passwd|secret|apikey|token|accesstoken|refreshtoken|sessiontoken|bearertoken|clientsecret|accountkey|secretaccesskey|authorization|cookie|setcookie|passphrase|hostcontext|pecontext|pepageload|sharedaccesssignature)$'
$providerPrefix = '(?:sk-(?:ant-|proj-|svcacct-)?|llx-|phc_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|npm_|glpat-|pypi-)'
$wrappedPrefix = '(?:' + $providerPrefix + '|AKIA|ASIA)'
$credentialPatterns = @(
  ('(?im)' + $wrappedPrefix + '[a-z0-9_-]{0,15}[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?:[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?=[ \t]*\r?$))*'),
  ('(?im)' + $providerPrefix + '[a-z0-9_-]{16,}(?:[ \t]*\r?\n[ \t]+[a-z0-9_-]+(?=[ \t]*\r?$))*'),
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
  if ((!$quoted -or !$exact) -and $value -match '^(?:true|false|null|[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?)$') { return $false }
  if ($exact) { return $true }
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
$utf8Strict = [Text.UTF8Encoding]::new($false, $true)
$byteText = [Text.Encoding]::GetEncoding(28591)

function Test-CredentialPath([string]$path) {
  foreach ($part in ($path -split '[/\\]')) { if ($part -match $credentialNames) { return $true } }
  return $false
}

function Remember-Credential([string]$value) {
  if ($value.Length -ge 8 -and $value.Length -le 4096 -and $value -ne '<redacted>') {
    $null = $knownValues.Add($value)
  }
}

function Redact([string]$text) {
  foreach ($value in $knownValues) { $text = $text.Replace($value, '<redacted>') }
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

function Test-CredentialText([string]$text) {
  $raw = $text
  $text = [regex]::Replace($text, '\\u([0-9a-fA-F]{4})|\\(["/\\rn])', [Text.RegularExpressions.MatchEvaluator]{
    param($match)
    if ($match.Groups[1].Success) { [string][char][Convert]::ToInt32($match.Groups[1].Value, 16) }
    elseif ($match.Groups[2].Value -ceq 'n') { [string][char]10 }
    elseif ($match.Groups[2].Value -ceq 'r') { [string][char]13 }
    else { $match.Groups[2].Value }
  })
  $joined = $text -replace '\r?\n[ \t]+', ''
  foreach ($value in $knownValues) { if ($raw.Contains($value) -or $text.Contains($value) -or $joined.Contains($value)) { return $true } }
  if ($auditToken.IsMatch($raw) -or $auditToken.IsMatch($joined)) { return $true }
  foreach ($pair in $auditPair.Matches($text)) {
    $name = $pair.Groups['name'].Value
    if (!$auditSensitiveName.IsMatch(($name -replace '[._-]', ''))) { continue }
    $quoted = $pair.Groups['quoted']
    $value = if ($quoted.Success) { $quoted.Value } else { $pair.Groups['value'].Value }
    if (!$quoted.Success -and $value -match '^[\[{]') { continue }
    if (Test-SecretValue $name $value $quoted.Success) { return $true }
  }
  foreach ($run in $auditRun.Matches($joined)) {
    if (!$fieldDelimiter.IsMatch($joined, $run.Index + $run.Length) -and (Test-HighEntropy $run.Value)) { return $true }
  }
  return $false
}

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
    if ((Test-CredentialText ($byteText.GetString($block, 0, $used))) -or
        (Test-CredentialText ([Text.Encoding]::UTF8.GetString($block, 0, $used)))) {
      throw 'Diagnostics privacy check found credential material in staged content.'
    }
    $even = $used - ($used % 2)
    foreach ($encoding in [Text.Encoding]::Unicode, [Text.Encoding]::BigEndianUnicode) {
      if ((Test-CredentialText ($encoding.GetString($block, 0, $even))) -or
          ($used -gt 2 -and (Test-CredentialText ($encoding.GetString($block, 1, $even - 2))))) {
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
    if ((Test-CredentialPath $entry.FullName) -or (Test-CredentialText $entry.FullName)) {
      throw 'Diagnostics privacy check found an excluded name in the archive.'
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
