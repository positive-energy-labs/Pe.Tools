# Publishes a signed installer candidate to an update feed folder, in the order an installed copy can trust.
# Everything is built and dry-run by the real updater in a local folder first, so a release it would refuse never reaches the feed.
param(
  [Parameter(Mandatory, HelpMessage = 'The folder `pe-sdk package --candidate` wrote. Its MSI must be signed.')][string]$Candidate,
  [Parameter(Mandatory, HelpMessage = 'The Releases folder inside the firm folder, or a throwaway folder for a test.')][string]$Feed,
  [Parameter(Mandatory, HelpMessage = 'Thumbprint of the signing certificate in Cert:\CurrentUser\My.')][string]$Thumbprint,
  [string]$Policy = "$PSScriptRoot\..\release-publisher-policy.json",
  [string]$PeSdk
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

function Need([bool]$Value, [string]$Message) { if (!$Value) { throw $Message } }
function Get-Sha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Publish-File([string]$Source, [string]$Target) {
  $part = "$Target.part"
  Copy-Item -LiteralPath $Source -Destination $part -Force
  Need ((Get-Sha256 $part) -eq (Get-Sha256 $Source)) "$part does not read back as it was written"
  Move-Item -LiteralPath $part -Destination $Target -Force
}

Need (Test-Path -LiteralPath $Policy -PathType Leaf) "No publisher policy at $Policy. Installed copies trust only the publisher it names."
$Policy = (Resolve-Path -LiteralPath $Policy).ProviderPath
Need (Test-Path -LiteralPath (Split-Path $Feed) -PathType Container) "$(Split-Path $Feed) is not there. Is Google Drive running?"
$cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint"
Need $cert.HasPrivateKey "This computer cannot sign with $($cert.Subject)"

$msi = @(Get-ChildItem -LiteralPath $Candidate -Filter '*.msi'); $receipts = @(Get-ChildItem -LiteralPath $Candidate -Filter '*.installer.json')
Need ($msi.Count -eq 1 -and $receipts.Count -eq 1) "$Candidate does not hold one MSI and its receipt"
$msi = $msi[0].FullName
$receipt = Get-Content -LiteralPath $receipts[0].FullName -Raw | ConvertFrom-Json
$sha256 = Get-Sha256 $msi
Need ($receipt.sha256 -eq $sha256) "The receipt describes other bytes than $msi"
$version = $receipt.releaseVersion
$artifact = "versions/$version/$(Split-Path $msi -Leaf)"

$generation = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
if (Test-Path -LiteralPath "$Feed\releases.json") {
  $live = (Get-Content -LiteralPath "$Feed\releases.json" -Raw | ConvertFrom-Json).selectionGeneration
  Need ($live -lt $generation) "The feed holds generation $live, which is later than now ($generation). Check this computer's clock and who wrote the feed."
}
if (Test-Path -LiteralPath "$Feed\$artifact") {
  Need ((Get-Sha256 "$Feed\$artifact") -eq $sha256) "$version was already published with other bytes. Raise the version."
}

$stage = Join-Path ([IO.Path]::GetTempPath()) "pe-publish-$([guid]::NewGuid().ToString('N'))"
try {
  $null = New-Item -ItemType Directory -Force "$stage\feed\versions\$version", "$stage\installed"
  Copy-Item -LiteralPath $msi -Destination "$stage\feed\$artifact"
  $shared = [ordered]@{ productId = $receipt.product; channel = 'stable'; selectionGeneration = $generation }
  $release = $shared + [ordered]@{
    architecture = 'x64'; upgradeCode = $receipt.msiUpgradeCode; semVer = $version; msiProductVersion = $receipt.msiProductVersion; persistedStateMajor = 1
    artifactRelativePath = $artifact; sizeBytes = (Get-Item -LiteralPath $msi).Length; sha256 = $sha256; publishedAtUtc = [datetime]::UtcNow.ToString('O')
  }
  $list = $shared + [ordered]@{ schemaVersion = 1; currentSemVer = $version; releases = @($release) } | ConvertTo-Json -Depth 4
  [IO.File]::WriteAllText("$stage\feed\releases.json", $list, [Text.UTF8Encoding]::new($false))
  $content = [Security.Cryptography.Pkcs.ContentInfo]::new([IO.File]::ReadAllBytes("$stage\feed\releases.json"))
  $cms = [Security.Cryptography.Pkcs.SignedCms]::new($content, $true)
  $signer = [Security.Cryptography.Pkcs.CmsSigner]::new($cert)
  $signer.DigestAlgorithm = [Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1')
  $signer.IncludeOption = 'WholeChain'
  $cms.ComputeSignature($signer, $false)
  [IO.File]::WriteAllBytes("$stage\feed\releases.json.p7s", $cms.Encode())

  $check = @('update', 'apply', '--dry-run', '--product-id', $receipt.product, '--manifest', "$stage\feed\releases.json", '--policy', $Policy,
    '--installed-dir', "$stage\installed", '--current-version', '0.0.0', '--state-root', "$stage\state", '--json')
  Push-Location $PSScriptRoot
  try { $answer = if ($PeSdk) { & $PeSdk @check } else { & dotnet tool run pe-sdk -- @check } } finally { Pop-Location }
  Need ($LASTEXITCODE -eq 0) "The updater refuses this release, so nothing was published: $answer"

  $null = New-Item -ItemType Directory -Force "$Feed\versions\$version"
  if (!(Test-Path -LiteralPath "$Feed\$artifact")) { Publish-File "$stage\feed\$artifact" "$Feed\$artifact" }
  Publish-File "$stage\feed\releases.json.p7s" "$Feed\releases.json.p7s"
  Publish-File "$stage\feed\releases.json" "$Feed\releases.json"
} finally { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
Write-Host "Published $version as generation $generation to $Feed. Let Google Drive finish uploading before you close this computer."
