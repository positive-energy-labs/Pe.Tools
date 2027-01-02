# Publishes an installer candidate to an update feed folder, in the order an installed copy can trust, and looks after the release keys.
# Everything is built and dry-run by the real updater in a local folder first, so a release it would refuse never reaches the feed.
param(
  [Parameter(HelpMessage = 'The folder `pe-sdk package --candidate` wrote.')][string]$Candidate,
  [Parameter(HelpMessage = 'The Releases folder inside the firm folder, or a throwaway folder for a test.')][string]$Feed,
  [Parameter(HelpMessage = 'Make another release key, and trust it from the next build on.')][switch]$NewKey,
  [Parameter(HelpMessage = 'Trust the certificate with this thumbprint from the next build on, such as one the firm bought.')][string]$AddKey,
  [Parameter(HelpMessage = 'Thumbprint of a key, or several with commas between. Alone: stop trusting it from the next build on. With -Candidate: do not sign with it.')][string]$Retire,
  [string]$Keys = "$PSScriptRoot\..\release-keys.json",
  [string]$PeSdk
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$madeHere = 'CN=Pe.Tools release key'
# Windows shows thumbprints with spaces and an invisible first character.
$AddKey = $AddKey -replace '[^0-9A-Fa-f]'
$retired = @($Retire -split ',' -replace '[^0-9A-Fa-f]' | Where-Object { $_ })

function Need([bool]$Value, [string]$Message) { if (!$Value) { throw $Message } }
function Get-Sha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-PublicKey($Certificate) { [Convert]::ToBase64String($Certificate.PublicKey.EncodedKeyValue.RawData) }
function Read-Keys([string]$Path) {
  foreach ($text in @((Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json).certificates)) {
    if ($text) { [Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]][Convert]::FromBase64String($text)) }
  }
}
function Publish-File([string]$Source, [string]$Target) {
  $part = "$Target.part"
  Copy-Item -LiteralPath $Source -Destination $part -Force
  Need ((Get-Sha256 $part) -eq (Get-Sha256 $Source)) "$part does not read back as it was written"
  Move-Item -LiteralPath $part -Destination $Target -Force
}

$Keys = (Resolve-Path -LiteralPath $Keys).ProviderPath
$trusted = @(Read-Keys $Keys)
if (!$Candidate -or !$trusted.Count) {
  foreach ($thumbprint in $retired) { Need ($thumbprint -in $trusted.Thumbprint) "$Keys does not trust a key with thumbprint $thumbprint, so there is nothing to retire." }
  $trusted = @($trusted | Where-Object Thumbprint -notin $retired)
  $added = if ($AddKey) { Get-Item -LiteralPath "Cert:\CurrentUser\My\$AddKey" } elseif ($NewKey -or (!$trusted.Count -and !$Retire)) {
    New-SelfSignedCertificate -Type Custom -Subject $madeHere -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyUsage DigitalSignature -KeyExportPolicy Exportable -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddYears(30)
  }
  if ($added) {
    Need $added.HasPrivateKey "This computer holds only the public half of $($added.Thumbprint), so it could not sign a release with it."
    $trusted += $added
  }
  Need ($added -or $Retire) 'Say what to publish with -Candidate and -Feed, or change the keys with -NewKey, -AddKey or -Retire.'
  Need ($trusted.Count -gt 0) 'That is the only key. Copies built without a key can never update themselves.'
  $rows = @($trusted | ForEach-Object { "    `"$([Convert]::ToBase64String($_.RawData))`"" }) -join ",`n"
  [IO.File]::WriteAllText($Keys, "{`n  `"certificates`": [`n$rows`n  ]`n}`n", [Text.UTF8Encoding]::new($false))
  Write-Host "$Keys now trusts: $(($trusted | ForEach-Object { "$($_.Subject) ($($_.Thumbprint))" }) -join ', ')."
  if ($added -and $added.Subject -eq $madeHere) {
    Write-Host @"

Made release key $($added.Thumbprint). Windows keeps its private half, encrypted, in your certificate store, and only your account on this computer can use it.

BACK IT UP NOW. If it is lost, every coworker has to install the next version by hand.
  Export-PfxCertificate -Cert Cert:\CurrentUser\My\$($added.Thumbprint) -FilePath `$HOME\release-key.pfx -Password (Read-Host -AsSecureString 'Password')
Put that file and its password in the firm's password manager, then delete the file. Never put it in this repo, in Google Drive or in chat: whoever has both can install software on every coworker's computer.
To publish from another computer or account:
  Import-PfxCertificate -FilePath `$HOME\release-key.pfx -CertStoreLocation Cert:\CurrentUser\My -Exportable -Password (Read-Host -AsSecureString 'Password')
"@
  }
  Write-Host "`nNothing was published. Commit $(Split-Path $Keys -Leaf) and build: copies trust these keys once they install that build."
  Need (!$Candidate) 'This candidate was built before these keys, so it was not published.'
  return
}

Need (!$NewKey -and !$AddKey) 'Change the keys in one run and publish the build that carries them in another.'
Need ([bool]$Feed) 'Say where to publish with -Feed.'
Need (Test-Path -LiteralPath (Split-Path $Feed) -PathType Container) "$(Split-Path $Feed) is not there. Is Google Drive running?"

$msi = @(Get-ChildItem -LiteralPath $Candidate -Filter '*.msi'); $receipts = @(Get-ChildItem -LiteralPath $Candidate -Filter '*.installer.json')
Need ($msi.Count -eq 1 -and $receipts.Count -eq 1) "$Candidate does not hold one MSI and its receipt"
$msi = $msi[0].FullName
$receipt = Get-Content -LiteralPath $receipts[0].FullName -Raw | ConvertFrom-Json
$sha256 = Get-Sha256 $msi
Need ($receipt.sha256 -eq $sha256) "The receipt describes other bytes than $msi"
$version = $receipt.releaseVersion
$artifact = "versions/$version/$(Split-Path $msi -Leaf)"

$generation = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$live = @()
if (Test-Path -LiteralPath "$Feed\releases.json") {
  $liveGeneration = (Get-Content -LiteralPath "$Feed\releases.json" -Raw | ConvertFrom-Json).selectionGeneration
  Need ($liveGeneration -lt $generation) "The feed holds generation $liveGeneration, which is later than now ($generation). Check this computer's clock and who wrote the feed."
  try {
    $liveSignature = [Security.Cryptography.Pkcs.SignedCms]::new([Security.Cryptography.Pkcs.ContentInfo]::new([IO.File]::ReadAllBytes("$Feed\releases.json")), $true)
    $liveSignature.Decode([IO.File]::ReadAllBytes("$Feed\releases.json.p7s"))
    $liveSignature.CheckSignature($true)
    $live = @($liveSignature.SignerInfos | ForEach-Object Certificate)
  } catch { throw "The release list in $Feed does not match its signature, so this release could leave behind copies that trust an older key. Google Drive may still be syncing, or an earlier publish stopped halfway. If this lasts, delete releases.json and releases.json.p7s there and publish again. $_" }
}
if (Test-Path -LiteralPath "$Feed\$artifact") {
  Need ((Get-Sha256 "$Feed\$artifact") -eq $sha256) "$version was already published with other bytes. Raise the version."
}

$stage = Join-Path ([IO.Path]::GetTempPath()) "pe-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
try {
  $null = New-Item -ItemType Directory -Force "$stage\feed\versions\$version", "$stage\installed"
  $expand = Start-Process msiexec.exe -ArgumentList "/a `"$msi`" /qn TARGETDIR=`"$stage\image`"" -Wait -PassThru
  Need ($expand.ExitCode -eq 0) "Windows Installer could not read ${msi}: exit $($expand.ExitCode)"
  $shipped = @(Get-ChildItem -LiteralPath "$stage\image" -Recurse -Filter 'release-keys.json')
  Need ($shipped.Count -eq 1) "$msi holds $($shipped.Count) release-keys.json files instead of one"
  $shipped = $shipped[0].FullName
  $next = @(Read-Keys $shipped | ForEach-Object { Get-PublicKey $_ })
  Need ($next.Count -gt 0) "$version carries no release key, so copies that installed it could never update again. Commit release-keys.json and build it again."

  # Copies that missed a release trust older keys, so whoever signed the last release signs this one too, until -Retire.
  # Before the first release nobody has signed yet, so every key made here signs.
  $wanted = $next + @($live | ForEach-Object { Get-PublicKey $_ })
  $held = @(Get-ChildItem 'Cert:\CurrentUser\My' | Where-Object { $_.HasPrivateKey -and $_.Thumbprint -notin $retired -and ((!$live.Count -and $_.Subject -eq $madeHere) -or (Get-PublicKey $_) -in $wanted) })
  $heldKeys = @($held | ForEach-Object { Get-PublicKey $_ })
  Need (@($next | Where-Object { $_ -in $heldKeys }).Count -gt 0) "This computer holds none of the release keys $version trusts, so nobody could publish the version after it. Restore the key from its backup."
  foreach ($certificate in $live) {
    Need ((Get-PublicKey $certificate) -in $heldKeys -or $certificate.Thumbprint -in $retired) "The published release is signed by $($certificate.Subject) ($($certificate.Thumbprint)), which this computer does not hold. Copies that trust only that key could not take this release. Restore the key from its backup, or accept that with -Retire $($certificate.Thumbprint)."
  }

  Copy-Item -LiteralPath $msi -Destination "$stage\feed\$artifact"
  $shared = [ordered]@{ productId = $receipt.product; channel = 'stable'; selectionGeneration = $generation }
  $release = $shared + [ordered]@{
    architecture = 'x64'; upgradeCode = $receipt.msiUpgradeCode; semVer = $version; msiProductVersion = $receipt.msiProductVersion; persistedStateMajor = 1
    artifactRelativePath = $artifact; sizeBytes = (Get-Item -LiteralPath $msi).Length; sha256 = $sha256; publishedAtUtc = [datetime]::UtcNow.ToString('O')
  }
  $list = $shared + [ordered]@{ schemaVersion = 1; currentSemVer = $version; releases = @($release) } | ConvertTo-Json -Depth 4
  [IO.File]::WriteAllText("$stage\feed\releases.json", $list, [Text.UTF8Encoding]::new($false))
  $cms = [Security.Cryptography.Pkcs.SignedCms]::new([Security.Cryptography.Pkcs.ContentInfo]::new([IO.File]::ReadAllBytes("$stage\feed\releases.json")), $true)
  foreach ($certificate in $held) {
    $signer = [Security.Cryptography.Pkcs.CmsSigner]::new($certificate)
    $signer.DigestAlgorithm = [Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1')
    $signer.IncludeOption = 'EndCertOnly'
    $cms.ComputeSignature($signer, $false)
  }
  [IO.File]::WriteAllBytes("$stage\feed\releases.json.p7s", $cms.Encode())

  $check = @('update', 'apply', '--dry-run', '--product-id', $receipt.product, '--manifest', "$stage\feed\releases.json", '--keys', $shipped,
    '--installed-dir', "$stage\installed", '--current-version', '0.0.0', '--trusted-generation-floor', (Get-Content -LiteralPath $shipped -Raw | ConvertFrom-Json).trustedGenerationFloor, '--state-root', "$stage\state", '--json')
  Push-Location $PSScriptRoot
  try { $answer = if ($PeSdk) { & $PeSdk @check } else { & dotnet tool run pe-sdk -- @check } } finally { Pop-Location }
  Need ($LASTEXITCODE -eq 0) "The updater refuses this release, so nothing was published: $answer"

  $null = New-Item -ItemType Directory -Force "$Feed\versions\$version"
  if (!(Test-Path -LiteralPath "$Feed\$artifact")) { Publish-File "$stage\feed\$artifact" "$Feed\$artifact" }
  Publish-File "$stage\feed\releases.json.p7s" "$Feed\releases.json.p7s"
  Publish-File "$stage\feed\releases.json" "$Feed\releases.json"
} finally { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
Write-Host "Published $version as generation $generation to $Feed, signed by $(($held | ForEach-Object Thumbprint) -join ', '). Let Google Drive finish uploading before you close this computer."
