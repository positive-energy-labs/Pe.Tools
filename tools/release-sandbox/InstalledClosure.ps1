function Get-GateProductVersion($Version) {
    # MSI upgrades compare only the numeric triple. Keep the suffix for release identity.
    $number = '(?:0|[1-9][0-9]*)'
    $identifier = "(?:$number|[0-9]*[A-Za-z-][A-Za-z0-9-]*)"
    if ($Version -isnot [string] -or $Version -cnotmatch "\A($number\.$number\.$number)(?:-$identifier(?:\.$identifier)*)?\z") {
        throw "Invalid MSI release version: $Version"
    }
    $product = [version]$Matches[1]
    if ($product.Major -gt 255 -or $product.Minor -gt 255 -or $product.Build -gt 65535) { throw "Invalid MSI product version: $product" }
    return $product
}

function Read-GateReceipt($Config, $Release, $Msi, $ReceiptPath) {
    $receipt = Get-Content -LiteralPath $ReceiptPath -Raw | ConvertFrom-Json
    if ($receipt.packageId -ne 'Pe.Tools' -or ![string]::Equals($receipt.releaseVersion, $Config.($Release+'Version'), [StringComparison]::Ordinal) -or
        $receipt.productVersion -isnot [string] -or $receipt.productVersion -cne (Get-GateProductVersion $receipt.releaseVersion).ToString() -or
        $receipt.productKind -ne 'Msi' -or $receipt.sha256 -ne $Msi.sha256 -or $receipt.sourceRevision -notmatch '^[a-fA-F0-9]{40}$') {
        throw "SDK installer receipt does not bind $Release version, source revision and final MSI hash."
    }
    $key = if ($Release -eq 'candidate') { 'sourceRevision' } else { 'previousSourceRevision' }
    if ($Config.$key -and $Config.$key -ne $receipt.sourceRevision) { throw "Unexpected $Release revision" }
    $Config | Add-Member -NotePropertyName $key -NotePropertyValue $receipt.sourceRevision -Force
    return $receipt
}

# The MSI Directory table uses LocalApp and AppData as its source directory names.
# Extract before installation so a misdirected administrative install cannot repair the bytes under test.
function Expand-GateMsi($Release, $Msi, $Receipt) {
    $admin = 'C:\GateAdmin-' + [guid]::NewGuid().ToString('N')
    New-Item -ItemType Directory $admin | Out-Null
    $log = "$admin.log"
    try {
        Install msiexec.exe ('/a "'+$Msi+'" /qn /norestart TARGETDIR="'+$admin+'" LocalAppDataFolder="'+$admin+'\LocalApp" AppDataFolder="'+$admin+'\AppData" /l*v "'+$log+'"') "$Release administrative extraction"
    } finally { Copy-Item -LiteralPath $log -Destination "$run\$Release-admin.log" }
    $database = @(Get-ChildItem -LiteralPath $admin -File -Force -Filter '*.msi')
    Check "$Release administrative database" ($database.Count -eq 1) @($database.FullName)
    $image = Get-GatePayload "$admin\LocalApp\Positive Energy\Pe.Tools" "$admin\AppData\Autodesk\Revit\Addins"
    $total = @(Get-ChildItem -LiteralPath $admin -Force -Recurse -File).Count
    # The receipt tallies payload files. The manifest and the administrative database are separate.
    $staged = ($Receipt.staged | Measure-Object -Property Files -Sum).Sum
    Check "$Release complete isolated extraction" ($total -eq $image.Count+1 -and $image.Count -eq $staged+1) @{root=$admin;files=$total;staged=$staged}
    $product = Get-Content -LiteralPath "$admin\LocalApp\Positive Energy\Pe.Tools\product.payloads.json" -Raw | ConvertFrom-Json
    Assert-GateLayout $image $product $Receipt.releaseVersion
    return $image
}

function Test-GateTrayRuntimePath($Path) {
    # TrayContext uses these locations for its installed WebView profile and cache stamp.
    return $Path -eq 'tray-cache-version-installed.json' -or
        ($Path -like 'tray-webview/*' -and $Path -notmatch '^tray-webview/dev-[0-9a-f]{12}/')
}

function Get-GatePayload($ProductRoot, $Addins, $Expected, $RuntimeFiles) {
    $files = @{}
    function Read-Tree($Directory, $Prefix) {
        if (!(Test-Path -LiteralPath $Directory)) { return }
        $folder = Get-Item -LiteralPath $Directory -Force
        if (!$folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Invalid payload directory: $Directory" }
        foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
            $name = $Prefix + $item.Name
            if ($name -eq 'Addins') { throw 'Addins must be in the roaming profile' }
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Payload link refused: $name" }
            if ($item.PSIsContainer) {
                if ($name -notin 'state','logs','cache','scratch') { Read-Tree $item.FullName "$name/" }
            } elseif ($null -ne $RuntimeFiles -and !$Expected.ContainsKey($name) -and (Test-GateTrayRuntimePath $name)) {
                # WebView keeps some profile files open exclusively while the installed tray runs.
                $RuntimeFiles.Add([pscustomobject]@{path=$name})
            } else {
                $files.Add($name, (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash)
            }
        }
    }
    Read-Tree $ProductRoot ''
    # In a disposable, Revit-free guest the entire roaming Addins tree belongs to this MSI.
    Read-Tree $Addins 'Addins/'
    return $files
}

function Assert-GateLayout($Image, $Product, $Version) {
    $years = @($Product.years)
    $smoke = @($Product.release.smokePaths | Where-Object { $_ -like 'app/bin/*' })
    if ($Product.product -ne 'Pe.Tools' -or $Product.version -cne $Version -or !$years.Count -or !$smoke.Count) { throw 'Incomplete MSI product manifest' }
    $required = @('bin/host/Pe.Host.exe','bin/pea/pea.exe','shims/pe-revit.exe','shims/pea.exe')
    foreach ($year in $years) {
        $required += "Addins/$year/Pe.App.addin"
        foreach ($file in 'Pe.App.dll','Pe.Revit.Loader.dll','Pe.Revit.Bridge.dll') { $required += "Addins/$year/Pe.App/$file" }
    }
    foreach ($path in $Image.Keys) {
        if ($path -eq 'product.payloads.json' -or $path -match '^(bin|shims)/') { continue }
        if ($path -notmatch '^Addins/(\d{4})/Pe\.App(\.addin|/.+)$' -or $Matches[1] -notin $years) { throw "Unexpected Revit layout: $path" }
    }
    foreach ($path in $smoke) { $required += $path.Substring(4) }
    foreach ($path in $required) { if (!$Image[$path]) { throw "Incomplete MSI image: $path" } }
}

function Compare-GatePayload($Expected, $Installed, $Output) {
    if (!$Expected.Count) { throw 'Empty administrative image' }
    $paths = $Expected.Clone()
    foreach ($path in $Installed.Keys) { $paths[$path] = $true }
    $rows = foreach ($path in ($paths.Keys | Sort-Object)) {
        $status = if (!$Expected[$path]) {'extra'} elseif (!$Installed[$path]) {'missing'} elseif ($Expected[$path] -ne $Installed[$path]) {'changed'} else {'match'}
        [pscustomobject]@{path=$path;sha256=$Expected[$path];installedSha256=$Installed[$path];status=$status}
    }
    $rows | ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding UTF8
    $different = @($rows | Where-Object status -ne 'match')
    if ($different.Count) { throw "$($different.Count) installed payload differences, see $Output" }
}

function Assert-GateInstalledClosure([string]$Release = 'candidate') {
    $expected = $images[$Release]
    $runtimeFiles = [Collections.Generic.List[object]]::new()
    $installed = Get-GatePayload $root $addins $expected $runtimeFiles
    ConvertTo-Json -InputObject ($runtimeFiles.ToArray()) | Set-Content -LiteralPath "$run\$Release-runtime-extras.json" -Encoding UTF8
    Compare-GatePayload $expected $installed "$run\$Release-payload-hashes.json"
    foreach ($year in Get-ChildItem -LiteralPath $addins -Directory -Force) {
        if (!$installed["Addins/$($year.Name)/Pe.App.addin"]) { throw "Unexpected Revit year directory: $year" }
        foreach ($folder in Get-ChildItem -LiteralPath $year.FullName -Directory -Force) {
            if ($folder.Name -ne 'Pe.App') { throw "Unexpected Revit add-in directory: $folder" }
        }
    }
    Check "$Release installed MSI file set and hashes" $true $expected.Count
    if ($Release -eq 'previous') {return}
    $sdkDll=Join-Path $root 'shims\Pe.Revit.Cli.dll';$sdkVersion=[Diagnostics.FileVersionInfo]::GetVersionInfo($sdkDll).ProductVersion
    Check 'Expected adopted SDK version' ($sdkVersion -eq $config.expectedSdkVersion -or $sdkVersion.StartsWith($config.expectedSdkVersion+'+')) $sdkVersion
    @{version=$sdkVersion;sha256=$installed['shims/Pe.Revit.Cli.dll']} | ConvertTo-Json | Set-Content "$run\installed-sdk-identity.json"
    $sdkPackage=@($config.files | Where-Object role -eq 'sdkPackage')[0]
    CompareSdkClosure (Join-Path $inputRoot $sdkPackage.name) (Join-Path $root 'shims') $config.expectedSdkVersion "$run\original-sdk-closure-comparison.json"
}
