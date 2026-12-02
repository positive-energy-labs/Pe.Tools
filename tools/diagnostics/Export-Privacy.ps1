# The collector and the publication check share these path and content rules.
$credentialNames = '^(?:.*\.context|.*\.(?:pfx|p12|pem|key|kdbx)|id_(?:rsa|ed25519|ecdsa)|\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|\.?(?:auth|credentials?|tokens?|providers|keys|secrets?|access|credential[-_]?store|login[-_]?data)(?:\.(?:json|jsonl|toml|yaml|yml|db|sqlite|dat))?|aps-auth|keychains?|\.ssh|\.aws|\.azure|gcloud|secrets\.json\.bak)(?:[.~]\d+|\.bak)?$'
$credentialKey = '(?:[a-z0-9-]+[_-])*(?:api[_-]?key|(?:service|access|refresh|id|auth|bearer|session)[_-]?token|token|password|passphrase|secret|client[_-]?secret|host[_-]?context|pe[-_]context|pe[-_]page[-_]load|authorization|cookie|credential(?:s)?)'
$credentialPatterns = @(
  '(?i)(?:sk-(?:ant-|proj-|svcacct-)?|llx-|phc_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|npm_|glpat-|pypi-)[a-z0-9_\-]{16,}',
  '(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])',
  '(?i)\bBearer\s+[A-Za-z0-9._+/=-]{8,}',
  '\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}',
  '(?s)-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY)-----.*?-----END (?:[A-Z0-9 ]*PRIVATE KEY)-----',
  '(?i)https?://[^/\s:@]+:[^/\s@]+@',
  '(?i)(?<![\w])(?:--?)?(?:encodedcommand|encodedarguments|timinginput)\s+(?!<redacted>)["'']?[A-Za-z0-9+/=]+["'']?'
)
$fieldStart = '(?i)(?<![\w-])(?<prefix>(?:(?:--?)?' + $credentialKey + '\\?["'']?\s*[:=]\s*|--?' + $credentialKey + '\s+))'
$redactedMarker = '(?:<redacted>|\\u003credacted\\u003e)'
$credentialFields = @(
  @{ Pattern = $fieldStart + '(?<quote>\\?["''])(?!' + $redactedMarker + '\k<quote>)(?:\\.|(?!\k<quote>)[^\\\r\n])*\k<quote>'
     Replacement = '${prefix}${quote}<redacted>${quote}' },
  @{ Pattern = $fieldStart + '(?!["''\\<])(?:Basic\s+)?[^\s"''<>,;}\]]{4,}'
     Replacement = '${prefix}<redacted>' }
)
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
  foreach ($field in $credentialFields) { $text = [regex]::Replace($text, $field.Pattern, $field.Replacement) }
  return $text
}

function Test-CredentialText([string]$text) {
  foreach ($value in $knownValues) { if ($text.Contains($value)) { return $true } }
  foreach ($pattern in $credentialPatterns) { if ([regex]::IsMatch($text, $pattern)) { return $true } }
  foreach ($field in $credentialFields) { if ([regex]::IsMatch($text, $field.Pattern)) { return $true } }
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
