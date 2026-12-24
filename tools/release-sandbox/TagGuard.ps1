# Refuses to prove a version that is already released: its evidence would describe different bytes under one name.
param([Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$Repository)
$ErrorActionPreference = 'Stop'
$found = @(git ls-remote --tags "https://github.com/$Repository" "refs/tags/v$Version")
if ($LASTEXITCODE -ne 0) { throw "Could not read the released tags of $Repository" }
if ($found.Count) { throw "v$Version is already released. Raise the version in product.payloads.json." }
"v$Version is not released yet"
