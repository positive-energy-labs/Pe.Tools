function Assert-GateInstalledClosure([string]$Release = 'candidate') {
    $zip=@($config.files | Where-Object role -eq ($Release+'Zip'))[0]
    $spec=@{candidateVersion=$config.($Release+'Version');files=$config.files;expectedSdkVersion=$config.expectedSdkVersion}
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[System.IO.Compression.ZipFile]::OpenRead((Join-Path $inputRoot $zip.name))
    $expected=[System.Collections.Generic.List[object]]::new()
    $checkLines=[System.Text.StringBuilder]::new()
    $sha=[Security.Cryptography.SHA256]::Create()
    try {
        $archiveManifestEntry=$archive.GetEntry('product.payloads.json')
        $reader=New-Object IO.StreamReader($archiveManifestEntry.Open())
        try {$archiveManifest=$reader.ReadToEnd() | ConvertFrom-Json} finally {$reader.Dispose()}
        Check 'Archive manifest version' ($archiveManifest.version -eq $spec.candidateVersion) $archiveManifest.version
        $payloadPrefixes=@()
        foreach ($payload in @($archiveManifest.payloads | Where-Object {$_.type -eq 'VersionedApp' -and $_.name -in 'host','pea','runtime','t3'})) {
            $payloadPrefixes+=@{name=$payload.name;prefix=($payload.source.TrimEnd('/')+'/')}
        }
        foreach ($entry in $archive.Entries) {
            if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('.pdb',[StringComparison]::OrdinalIgnoreCase)) {continue}
            $mapped=$null
            foreach ($p in $payloadPrefixes) {
                if ($entry.FullName.StartsWith($p.prefix,[StringComparison]::Ordinal)) {
                    $mapped='bin/'+$p.name+'/'+$entry.FullName.Substring($p.prefix.Length);break
                }
            }
            if (!$mapped) {continue}
            if ($mapped.Split('/') -contains '..') { throw 'Archive payload escaped installed root' }
            $path=$mapped
            $stream=$entry.Open()
            try {$hash=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')} finally {$stream.Dispose()}
            $diskPath=Join-Path $root $path
            if (!(Test-Path -LiteralPath $diskPath -PathType Leaf)) {
                if ($checkLines.Length -gt 0) { [IO.File]::AppendAllText("$run\checks.jsonl", $checkLines.ToString()); $checkLines.Clear() | Out-Null }
                Check ('Final shippable payload '+$path) $false 'missing'
            }
            $diskStream=[IO.File]::OpenRead($diskPath)
            try {$actual=[BitConverter]::ToString($sha.ComputeHash($diskStream)).Replace('-','')} finally {$diskStream.Dispose()}
            $expected.Add(@{path=$path;sha256=$hash;installedSha256=$actual})
            $passed=($actual -eq $hash)
            [void]$checkLines.AppendLine((@{name=('Final shippable payload '+$path);passed=$passed;detail=$hash;atUtc=[datetime]::UtcNow.ToString('o')} | ConvertTo-Json -Compress))
            if (!$passed) {
                [IO.File]::AppendAllText("$run\checks.jsonl", $checkLines.ToString())
                throw ('Final shippable payload '+$path)
            }
        }
        if ($checkLines.Length -gt 0) { [IO.File]::AppendAllText("$run\checks.jsonl", $checkLines.ToString()) }
    } finally {$sha.Dispose();$archive.Dispose()}
    Check 'Archive covers host and Pea payloads' (@($expected | Where-Object path -eq 'bin/host/Pe.Host.exe').Count -eq 1 -and @($expected | Where-Object path -eq 'bin/pea/pea.exe').Count -eq 1) $expected.Count
    # Each release declares its own required files, including its particular layout of p3.
    $required = @($archiveManifest.release.smokePaths | Where-Object { $_ -like 'app/bin/*' })
    Check 'Release declares installed smoke paths' ($required.Count -gt 0) $required.Count
    foreach($pathInApp in $required) {
        $file = $pathInApp.Substring(4)
        Check "Archive covers $file" (@($expected | Where-Object path -eq $file).Count -eq 1) $expected.Count
    }
    $expected | ConvertTo-Json -Depth 4 | Set-Content "$run\$Release-payload-hashes.json"
    if ($Release -eq 'previous') {return}
    $sdkDll=Join-Path $root 'shims\Pe.Revit.Cli.dll';$sdkVersion=[Diagnostics.FileVersionInfo]::GetVersionInfo($sdkDll).ProductVersion
    Check 'Expected adopted SDK version' ($spec.expectedSdkVersion -match '^0\.1\.0-beta\.[0-9]+$' -and ($sdkVersion -eq $spec.expectedSdkVersion -or $sdkVersion.StartsWith($spec.expectedSdkVersion+'+'))) $sdkVersion
    @{version=$sdkVersion;sha256=(Get-FileHash $sdkDll).Hash} | ConvertTo-Json | Set-Content "$run\installed-sdk-identity.json"
    $sdkPackage=@($spec.files | Where-Object role -eq 'sdkPackage')[0]
    CompareSdkClosure (Join-Path $inputRoot $sdkPackage.name) (Join-Path $root 'shims') $spec.expectedSdkVersion "$run\original-sdk-closure-comparison.json"
}
