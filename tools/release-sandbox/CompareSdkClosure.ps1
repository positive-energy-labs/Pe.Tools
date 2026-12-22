function CompareSdkClosure([string]$Package,[string]$ShimRoot,[string]$ExpectedVersion,[string]$Output) {
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead($Package);$rows=@()
    try {
        $nuspec=$archive.GetEntry('Pe.Revit.Cli.nuspec');if (!$nuspec) {throw 'Original CLI package metadata missing'}
        $reader=[IO.StreamReader]::new($nuspec.Open());try {$metadata=[xml]$reader.ReadToEnd()} finally {$reader.Dispose()}
        $version=$metadata.SelectSingleNode('//*[local-name()="metadata"]/*[local-name()="version"]').InnerText
        if ($version -ne $ExpectedVersion) {throw 'Original CLI package version mismatch'}
        # ProductManifest.InstalledCliImage deploys this exact RID publish flat under shims; the portable tool root is not its byte authority.
        $images=@($archive.Entries | Where-Object FullName -match '^tools/[^/]+/any/installed/win-x64/Pe\.Revit\.Cli\.dll$')
        if ($images.Count -ne 1) {throw 'Expected one installed win-x64 CLI image'}
        $prefix=$images[0].FullName.Substring(0,$images[0].FullName.LastIndexOf('/')+1)
        foreach ($entry in $archive.Entries) {
            if (!$entry.FullName.StartsWith($prefix,[StringComparison]::Ordinal) -or $entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('.pdb',[StringComparison]::OrdinalIgnoreCase) -or $entry.FullName -ceq ($prefix+'DotnetToolSettings.xml')) {continue}
            $relative=$entry.FullName.Substring($prefix.Length)
            if ($relative -ceq 'Pe.Revit.Cli.exe') {$relative='pe-revit.exe'}
            if ($relative.Split('/') -contains '..') {throw 'SDK archive path escape refused'}
            $stream=$entry.Open();$sha=[Security.Cryptography.SHA256]::Create()
            try {$hash=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')} finally {$stream.Dispose();$sha.Dispose()}
            $installed=(Get-FileHash -LiteralPath (Join-Path $ShimRoot $relative) -Algorithm SHA256).Hash
            $rows+=@{path=$relative;packagePath=$entry.FullName;originalPackageSha256=$hash;installedSha256=$installed}
            if ($installed -ne $hash) {throw ('Installed SDK image closure mismatch: '+$relative)}
        }
        foreach ($required in @('pe-revit.exe','Pe.Revit.Cli.dll','Pe.Revit.Cli.deps.json','Pe.Revit.Cli.runtimeconfig.json','Pe.Revit.Seat.Capture.dll','Pe.Revit.Seat.Automation.dll')) {
            if (@($rows | Where-Object path -eq $required).Count -ne 1) {throw ('Original SDK required runtime file missing: '+$required)}
        }
        foreach ($leaf in 'Pe.Revit.Loader.dll','Pe.Revit.Seat.Worker.exe') {
            if (!@($rows | Where-Object { [IO.Path]::GetFileName($_.path) -eq $leaf }).Count) {throw "Missing operator dependency: $leaf"}
        }
    } finally {$archive.Dispose();$rows | ConvertTo-Json -Depth 5 | Set-Content $Output}
}
