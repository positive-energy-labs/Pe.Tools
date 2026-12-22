param([switch]$ClosureOnly)
$ErrorActionPreference = 'Stop'
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('pe-sandbox-check-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $scratch | Out-Null
try {
    . "$PSScriptRoot\Boundary.ps1"
    . "$PSScriptRoot\Evidence.ps1"
    . "$PSScriptRoot\AutomaticBoundary.ps1"
    . "$PSScriptRoot\UpdateReceipt.ps1"
    . "$PSScriptRoot\CompareSdkClosure.ps1"
    . "$PSScriptRoot\VcRuntime.ps1"
    foreach ($script in Get-ChildItem $PSScriptRoot -Filter '*.ps1') {
        $tokens = $null; $errors = $null
        [Management.Automation.Language.Parser]::ParseFile($script.FullName, [ref]$tokens, [ref]$errors) | Out-Null
        if ($errors.Count) { throw ($errors | Out-String) }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $packageDirectory=Join-Path $scratch 'sdk-package';$shims=Join-Path $scratch 'sdk-shims'
    New-Item -ItemType Directory $packageDirectory,$shims|Out-Null
    '<package><metadata><version>0.1.0-beta.196</version></metadata></package>'|Set-Content "$packageDirectory\Pe.Revit.Cli.nuspec"
    $names=@('Pe.Revit.Cli.exe','Pe.Revit.Cli.dll','Pe.Revit.Cli.deps.json','Pe.Revit.Cli.runtimeconfig.json','Pe.Revit.Seat.Capture.dll','Pe.Revit.Seat.Automation.dll','Pe.Revit.Loader.dll','Pe.Revit.Seat.Worker.exe','third-party.dll')
    foreach($name in $names) {
        $portable=Join-Path $packageDirectory ('tools/net8.0/any/'+$name)
        $rid=Join-Path $packageDirectory ('tools/net8.0/any/installed/win-x64/'+$name)
        $installed=Join-Path $shims $(if($name -eq 'Pe.Revit.Cli.exe'){'pe-revit.exe'}else{$name})
        New-Item -ItemType Directory (Split-Path $portable),(Split-Path $rid),(Split-Path $installed) -Force|Out-Null
        ('wrong portable bytes '+$name)|Set-Content $portable
        ('exact RID bytes '+$name)|Set-Content $rid
        Copy-Item $rid $installed
    }
    foreach($name in 'DotnetToolSettings.xml','symbols.pdb'){'not installed'|Set-Content "$packageDirectory\tools\net8.0\any\installed\win-x64\$name"}
    $package=Join-Path $scratch 'sdk-closure.nupkg';$archive=[IO.Compression.ZipFile]::Open($package,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach($file in Get-ChildItem $packageDirectory -File -Recurse) {
            $name=$file.FullName.Substring($packageDirectory.Length+1).Replace('\','/')
            $entry=$archive.CreateEntry($name);$output=$entry.Open();$input=[IO.File]::OpenRead($file.FullName)
            try{$input.CopyTo($output)}finally{$input.Dispose();$output.Dispose()}
        }
    }finally{$archive.Dispose()}
    CompareSdkClosure $package $shims '0.1.0-beta.196' "$scratch\sdk-closure.json"
    foreach($bad in 'version','managed-bytes','deps-bytes','runtimeconfig-bytes','third-party-bytes','required-runtime') {
        $changed=switch($bad){'managed-bytes'{'Pe.Revit.Cli.dll'} 'deps-bytes'{'Pe.Revit.Cli.deps.json'} 'runtimeconfig-bytes'{'Pe.Revit.Cli.runtimeconfig.json'} 'third-party-bytes'{'third-party.dll'} 'required-runtime'{'Pe.Revit.Seat.Worker.exe'}}
        if($changed){if($bad -eq 'required-runtime'){Remove-Item (Join-Path $shims $changed)}else{'changed RID bytes'|Set-Content (Join-Path $shims $changed)}}
        $refused=$false
        try{CompareSdkClosure $package $shims $(if($bad -eq 'version'){'0.1.0-beta.197'}else{'0.1.0-beta.196'}) "$scratch\sdk-refused-$bad.json"}catch{$refused=$true}
        if(!$refused){throw "SDK RID byte closure accepted $bad."}
        if($changed){Copy-Item (Join-Path $packageDirectory ('tools/net8.0/any/installed/win-x64/'+$changed)) (Join-Path $shims $changed)}
    }
    . "$PSScriptRoot\InstalledClosure.ps1"
    $product = Join-Path $scratch 'product'
    $roaming = Join-Path $scratch 'Addins'
    $operator = Join-Path $product 'shims/pe-revit.exe'
    $hostExe = Join-Path $product 'bin/host/Pe.Host.exe'
    $bridge = Join-Path $roaming '2025/Pe.App/Pe.Revit.Bridge.dll'
    foreach ($file in $operator,$hostExe,$bridge) {
        New-Item -ItemType Directory -Path (Split-Path $file) -Force | Out-Null
        Copy-Item -LiteralPath $PSCommandPath -Destination $file
    }
    $expected = Get-GatePayload $product $roaming
    if ($expected.Count -ne 3) { throw 'Incomplete MSI payload inventory' }
    $comparison = Join-Path $scratch 'comparison.json'
    Compare-GatePayload $expected (Get-GatePayload $product $roaming) $comparison
    $stamp = 'tray-cache-version-installed.json'
    $profile = 'tray-webview/EBWebView/BrowserMetrics/open.pma'
    $profileFile = Join-Path $product $profile
    New-Item -ItemType Directory -Path (Split-Path $profileFile) -Force | Out-Null
    'stamp' | Set-Content -LiteralPath (Join-Path $product $stamp)
    'metrics' | Set-Content -LiteralPath $profileFile
    $runtime = [Collections.Generic.List[object]]::new()
    $writer = [IO.File]::Open($profileFile, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        Compare-GatePayload $expected (Get-GatePayload $product $roaming $expected $runtime) $comparison
    } finally { $writer.Dispose() }
    if ($runtime.Count -ne 2 -or $runtime.path -notcontains $stamp -or $runtime.path -notcontains $profile) {
        throw 'Incomplete installed tray runtime inventory'
    }
    $refused = $false
    try { Compare-GatePayload $expected (Get-GatePayload $product $roaming) $comparison }
    catch { $refused = $_.Exception.Message -like '2 installed payload differences*' }
    if (!$refused) { throw 'Strict MSI comparison accepted runtime extras' }
    $declared = $expected.Clone()
    $declared[$stamp] = 'different MSI bytes'
    $refused = $false
    try { Compare-GatePayload $declared (Get-GatePayload $product $roaming $declared $runtime) $comparison }
    catch { $refused = $_.Exception.Message -like '1 installed payload differences*' }
    $rows = Get-Content -LiteralPath $comparison -Raw | ConvertFrom-Json
    if (!$refused -or ($rows | Where-Object status -eq 'changed').path -ne $stamp) {
        throw 'Declared MSI file was mistaken for runtime data'
    }
    foreach ($unexpected in 'tray-webview-stale/a', 'tray-cache-version-dev.json', 'tray-webview/dev-a1b2c3d4e5f6/a') {
        $unexpectedFile = Join-Path $product $unexpected
        New-Item -ItemType Directory -Path (Split-Path $unexpectedFile) -Force | Out-Null
        'stale' | Set-Content -LiteralPath $unexpectedFile
        $refused = $false
        try { Compare-GatePayload $expected (Get-GatePayload $product $roaming $expected $runtime) $comparison }
        catch { $refused = $_.Exception.Message -like '1 installed payload differences*' }
        $rows = Get-Content -LiteralPath $comparison -Raw | ConvertFrom-Json
        if (!$refused -or ($rows | Where-Object status -eq 'extra').path -ne $unexpected) {
            throw "Unexpected extra passed installed closure: $unexpected"
        }
        Remove-Item -LiteralPath $unexpectedFile
    }
    New-Item -ItemType Directory -Path "$product/cache" | Out-Null
    Copy-Item -LiteralPath $operator -Destination "$product/cache/mutable"
    Copy-Item -LiteralPath $operator -Destination "$product/stale.exe"
    Remove-Item -LiteralPath $operator
    'changed' | Set-Content -LiteralPath $hostExe
    Copy-Item -LiteralPath $bridge -Destination "$roaming/2025/00-Pe.App.addin"
    'changed' | Set-Content -LiteralPath $bridge
    $refused = $false
    try { Compare-GatePayload $expected (Get-GatePayload $product $roaming $expected $runtime) $comparison } catch { $refused = $_.Exception.Message -like '5 installed payload differences*' }
    $rows = Get-Content -LiteralPath $comparison -Raw | ConvertFrom-Json
    if (!$refused -or @($rows | Where-Object status -eq 'changed').Count -ne 2 -or
        ($rows | Where-Object status -eq 'missing').path -ne 'shims/pe-revit.exe' -or
        ($rows | Where-Object status -eq 'extra').path -notcontains 'Addins/2025/00-Pe.App.addin' -or
        ($rows | Where-Object status -eq 'extra').path -notcontains 'stale.exe') { throw 'Incomplete MSI difference evidence' }
    'PASS: syntax, operator package, strict MSI file comparison, and installed tray-runtime inventory.'
    $files = @()
    foreach ($release in 'previous', 'candidate') {
        $role = $release + 'Msi'
        $path = Join-Path $scratch ($role + '.msi')
        $role | Set-Content $path
        $hash = (Get-FileHash $path).Hash
        $files += @{ role = $role; name = $role + '.msi'; path = $path; sha256 = $hash }
        $role = $release + 'Receipt'
        $path = Join-Path $scratch ($role + '.json')
        @{ packageId = 'Pe.Tools'; releaseVersion = $(if ($release -eq 'previous') { '0.7.9' } else { '0.7.10-beta.1' }); productVersion = $(if ($release -eq 'previous') { '0.7.9' } else { '0.7.10' }); productKind = 'Msi'; sourceRevision = $(if ($release -eq 'previous') { 'a' * 40 } else { 'b' * 40 }); sha256 = $hash } | ConvertTo-Json | Set-Content $path
        $files += @{ role = $role; name = $role + '.json'; path = $path; sha256 = (Get-FileHash $path).Hash }
    }
    $path = Join-Path $scratch 'sdk.nupkg'; 'exact package fixture' | Set-Content $path
    $files += @{ role = 'sdkPackage'; name = 'sdk.nupkg'; path = $path; sha256 = (Get-FileHash $path).Hash }
    $spec = Join-Path $scratch 'spec.json'
    @{ previousVersion = '0.7.9'; candidateVersion = '0.7.10-beta.1'; expectedSdkVersion = '0.1.0-beta.196'; files = $files } | ConvertTo-Json -Depth 10 | Set-Content $spec
    $config = Get-Content $spec -Raw | ConvertFrom-Json
    Read-GateReceipt $config previous $files[0] $files[1].path | Out-Null
    Read-GateReceipt $config candidate $files[2] $files[3].path | Out-Null
    if ($config.previousSourceRevision -ne 'a'*40 -or $config.sourceRevision -ne 'b'*40) { throw 'Endpoint revisions lost.' }
    foreach ($candidate in '0.7.9-beta.2','0.7.8','0.7','0.7.10.1','0.7.10-','0.7.10-beta..1','0.7.10-beta.01','0.07.10','0.7.65536') {
        $wrong = Get-Content $spec -Raw | ConvertFrom-Json
        $wrong.previousVersion = '0.7.9-beta.1'
        $wrong.candidateVersion = $candidate
        $wrong | ConvertTo-Json -Depth 10 | Set-Content "$scratch/wrong.json"
        $refused = $false
        try { & "$PSScriptRoot\Prepare.ps1" -Spec "$scratch/wrong.json" -RunDirectory "$scratch/wrong" | Out-Null }
        catch { $refused = $_.Exception.Message -match '^(Candidate MSI product version must increase|Invalid MSI)' }
        if (!$refused -or (Test-Path "$scratch/wrong")) { throw "Unexpected version verdict for $candidate" }
    }
    $wrong = Get-Content $spec -Raw | ConvertFrom-Json
    $wrong.candidateVersion = '0.7.10-BETA.1'
    $refused = $false
    try { Read-GateReceipt $wrong candidate $files[2] $files[3].path | Out-Null } catch { $refused = $_.Exception.Message -like 'SDK installer receipt does not bind candidate*' }
    if (!$refused) { throw 'Changed release suffix accepted' }
    $wrong = Get-Content $files[3].path -Raw | ConvertFrom-Json
    $wrong.productVersion = "0.7.11"
    $wrong | ConvertTo-Json | Set-Content "$scratch/wrong-product.json"
    $refused = $false
    try { Read-GateReceipt $config candidate $files[2] "$scratch/wrong-product.json" | Out-Null } catch { $refused = $_.Exception.Message -like "SDK installer receipt does not bind candidate*" }
    if (!$refused) { throw "Changed receipt product version accepted" }
    'PASS: strictly increasing MSI versions and exact prerelease identity.'
    foreach ($release in 'previous','candidate') {
        $wrong = Get-Content $spec -Raw | ConvertFrom-Json
        $endpoint = @($wrong.files | Where-Object role -eq ($release+'Msi'))[0]
        $other = @($wrong.files | Where-Object { $_.role -like '*Msi' -and $_.role -ne $endpoint.role })[0]
        $endpoint.path = $other.path; $endpoint.sha256 = $other.sha256
        $wrong | ConvertTo-Json -Depth 10 | Set-Content "$scratch/wrong.json"
        $refused = $false
        try { & "$PSScriptRoot\Prepare.ps1" -Spec "$scratch/wrong.json" -RunDirectory "$scratch/wrong" | Out-Null } catch { $refused = $_.Exception.Message -like "SDK installer receipt does not bind $release*" }
        if (!$refused -or (Test-Path "$scratch/wrong")) { throw "Unbound $release MSI accepted" }
    }
    'PASS: both original MSI receipt bindings and refusal before staging.'
    & "$PSScriptRoot\CheckAutomatic.ps1"
    if ($ClosureOnly) { return }
    $vcRuntime = Get-GateVcRuntime
    $badVc = Join-Path $scratch 'changed-vc.exe'; 'not the pinned runtime' | Set-Content $badVc
    $refused = $false
    try { Assert-GateVcRuntime $badVc } catch { $refused = $true }
    if (!$refused) { throw 'Changed VC++ installer accepted.' }
    $refused = $false
    try { Assert-GateVcRuntime (Join-Path $scratch 'missing-vc.exe') } catch { $refused = $true }
    if (!$refused) { throw 'Missing VC++ installer accepted.' }
    function Install($file, $arguments, $name) {
        if ($file -ne $vcRuntime.path -or $arguments -notlike '/install /quiet /norestart /log *' -or $name -ne 'Mandatory VC++ x64 runtime') { throw 'VC++ bootstrap invocation changed.' }
        $script:vcInvoked = $true
    }
    Install-GateVcRuntime (Split-Path $vcRuntime.path) $scratch
    if (!$script:vcInvoked) { throw 'Mandatory VC++ bootstrap did not invoke installer.' }
    Add-Type -Path "$PSScriptRoot\Windows.cs"
    $privateStatic = [Reflection.BindingFlags]'NonPublic,Static'
    $activeControl = [PeConsoleObserver].GetField('controlTitle', $privateStatic)
    $caption = 'PE_CONSOLE_OBSERVER_CONTROL_' + [guid]::NewGuid().ToString('N')
    $activeControl.SetValue($null, $caption)
    $controlTitle = [PeConsoleObserver].GetMethod('IsControlTitle', $privateStatic)
    foreach ($title in $caption, (' ' + $caption + ' ')) {
        if (!$controlTitle.Invoke($null, @($title))) { throw 'Exact trimmed control caption was refused.' }
    }
    foreach ($title in '', 'PE_CONSOLE_OBSERVER_CONTROL', ('PE_CONSOLE_OBSERVER_CONTROL_' + [guid]::NewGuid().ToString('N')), ($caption + '-other'), ('other-' + $caption)) {
        if ($controlTitle.Invoke($null, @($title))) { throw 'Unrelated caption was accepted as the control.' }
    }
    $controlMatch = [PeConsoleObserver].GetMethod('MatchesControl', $privateStatic)
    $controlStarted = [DateTime]::UtcNow
    $controlEvent = [PeConsoleObserver+EventEvidence]::new()
    $controlEvent.AtUtc = $controlStarted.ToString('o')
    $controlEvent.Window = [PeConsoleObserver+Window]::new(); $controlEvent.Window.Handle = 'control'; $controlEvent.Window.Displayed = $true; $controlEvent.Window.Title = $caption
    if (!$controlMatch.Invoke($null, @($controlEvent, 'control', $controlStarted)) -or $controlMatch.Invoke($null, @($controlEvent, 'foreign', $controlStarted)) -or $controlMatch.Invoke($null, @($controlEvent, 'control', $controlStarted.AddSeconds(1)))) { throw 'Control event accepted a different window or old event.' }
    $controlEvent.Window.Title = $caption + '-foreign'; $controlEvent.Window.ControlSentinel = $true
    if ($controlMatch.Invoke($null, @($controlEvent, 'control', $controlStarted))) { throw 'Stale sentinel flag accepted a foreign control caption.' }
    $activeControl.SetValue($null, $null)
    if ($controlTitle.Invoke($null, @($caption))) { throw 'Retired control caption remained eligible.' }
    $controlWait = [PeConsoleObserver].GetMethod('WaitForControl', $privateStatic)
    $controlDelay = [Diagnostics.Stopwatch]::StartNew()
    $controlWait.Invoke($null, @([Func[bool]]{ $controlDelay.ElapsedMilliseconds -ge 40 }, 1000))
    $refused = $false
    try { $controlWait.Invoke($null, @([Func[bool]]{ $false }, 40)) } catch {
        if ($_.Exception.GetBaseException() -isnot [TimeoutException]) { throw }
        $refused = $true
    }
    if (!$refused) { throw 'Never-visible control did not time out.' }
    foreach ($exit in 0, 7) {
        $process = Start-Process (Join-Path $PSHOME 'powershell.exe') -ArgumentList ('-NoProfile -NonInteractive -Command exit ' + $exit) -PassThru -WindowStyle Hidden
        $handle = $process.Handle
        if (!$process.WaitForExit(15000) -or $process.ExitCode -ne $exit) { throw 'Short-lived process collector lost exit code.' }
    }
    $evidence = Join-Path $scratch 'evidence'
    New-Item -ItemType Directory (Join-Path $evidence 'nested') -Force | Out-Null
    $activePath = Join-Path $evidence 'nested\redirect.txt'
    'active stdout bytes' | Set-Content $activePath
    $writer = [IO.File]::Open($activePath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
    try {
        Complete-GateEvidence $evidence {} @{ state = 'PROVEN' }
        $hashes = Get-Content "$evidence\output-hashes.json" -Raw | ConvertFrom-Json
        if (@($hashes | Where-Object Path -eq $activePath).Count -ne 1 -or (Get-Content "$evidence\result.json" -Raw | ConvertFrom-Json).state -ne 'PROVEN') { throw 'Active redirected file or nested evidence was omitted.' }
    } finally { $writer.Dispose() }
    foreach ($failure in 'cleanup', 'hash') {
        $refused = $false
        try {
            if ($failure -eq 'cleanup') { Complete-GateEvidence $evidence { throw 'Injected cleanup failure' } @{ state = 'PROVEN' } }
            else { Complete-GateEvidence $evidence {} @{ state = 'PROVEN' } { param($path) throw 'Injected hash failure' } }
        } catch { $refused = $true }
        $failed = Get-Content "$evidence\result.json" -Raw | ConvertFrom-Json
        if (!$refused -or $failed.state -eq 'PROVEN' -or ($failure -eq 'hash' -and !$failed.collectionFailed) -or ($failure -eq 'cleanup' -and !$failed.cleanupFailed)) { throw 'Finalization failure retained false success.' }
    }
    $run = $scratch
    $fakeSdk = Join-Path $scratch 'fake-sdk.ps1'
    '@{ result = @{ state = ''ok''; received = $args } } | ConvertTo-Json -Depth 5' | Set-Content $fakeSdk
    $fake = Invoke-GateSdk (Join-Path $PSHOME 'powershell.exe') @('-NoProfile', '-File', $fakeSdk, '--installed', 'value with spaces') 'fake-sdk'
    if ($fake.result.state -ne 'ok' -or $fake.result.received[0] -ne '--installed' -or $fake.result.received[1] -ne 'value with spaces' -or $fake.result.received[2] -ne '--json') { throw 'SDK invocation argv or JSON boundary broke.' }
    if (@(Get-Content "$run\commands.jsonl" | ConvertFrom-Json).name -ne 'fake-sdk') { throw 'SDK command record was not appended as one JSON line.' }
    $wsb = & "$PSScriptRoot\Prepare.ps1" -Spec $spec -RunDirectory "$scratch\run"
    $prepared = Get-Content "$scratch\run\input\gate.json" -Raw | ConvertFrom-Json
    $stagedVc = @($prepared.files | Where-Object role -eq 'vcRuntime')
    if ($stagedVc.Count -ne 1 -or $stagedVc[0].sha256 -ne $vcRuntime.sha256) { throw 'Preparation did not inject the mandatory pinned VC++ installer.' }
    Assert-GateVcRuntime "$scratch\run\input\vc_redist.x64.exe"
    $forbiddenSpec = Join-Path $scratch 'optional-vc-spec.json'
    $forbidden = Get-Content $spec -Raw | ConvertFrom-Json
    $forbidden.files += $vcRuntime
    $forbidden | ConvertTo-Json -Depth 10 | Set-Content $forbiddenSpec
    $refused = $false
    try { & "$PSScriptRoot\Prepare.ps1" -Spec $forbiddenSpec -RunDirectory "$scratch\optional-vc" | Out-Null } catch { $refused = $_.Exception.Message -eq 'Unsupported input role: vcRuntime' }
    if (!$refused -or (Test-Path "$scratch\optional-vc")) { throw 'Caller-controlled VC++ prerequisite accepted.' }
    $mcpStaged = "$scratch\run\input\ReadInstalledMcp.ps1"
    if (!(Test-Path $mcpStaged) -or (Get-FileHash $mcpStaged).Hash -ne (Get-FileHash "$PSScriptRoot\ReadInstalledMcp.ps1").Hash) { throw 'Installed MCP helper was not staged byte-identically.' }
    $stagedHashes = Get-Content "$scratch\run\input-hashes.json" -Raw | ConvertFrom-Json
    if (!@($stagedHashes | Where-Object { $_.Path -eq $mcpStaged -and $_.Hash -eq (Get-FileHash $mcpStaged).Hash }).Count) { throw 'MCP staged helper hash missing.' }
    foreach ($mode in 'ok', 'tool-failed', 'close-failed', 'malformed-map') {
        $fixtureOutput = Join-Path $scratch ('mcp-' + $mode)
        New-Item -ItemType Directory $fixtureOutput | Out-Null
        $job = Start-Job -ArgumentList $fixtureOutput, $mode -ScriptBlock {
            param($directory, $mode)
            $ErrorActionPreference = 'Stop'
            $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
            try {
                $listener.Start(); $listener.LocalEndpoint.Port | Set-Content "$directory\port.txt"
                for ($index = 0; $index -lt 4; $index++) {
                    $client = $listener.AcceptTcpClient(); $stream = $client.GetStream()
                    $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $false, 1024, $true)
                    $line = $reader.ReadLine(); $method = $line.Split(' ')[0]; $headers = @{}
                    while (($line = $reader.ReadLine()) -ne '') { $colon = $line.IndexOf(':'); $headers[$line.Substring(0, $colon).ToLowerInvariant()] = $line.Substring($colon + 1).Trim() }
                    $body = ''
                    if ($headers['content-length']) { $buffer = New-Object char[] ([int]$headers['content-length']); $offset = 0; while ($offset -lt $buffer.Length) { $read = $reader.Read($buffer, $offset, $buffer.Length - $offset); if (!$read) { throw 'Fixture request body ended early.' }; $offset += $read }; $body = -join $buffer }
                    @{ method = $method; headers = $headers; body = $body } | ConvertTo-Json -Depth 8 -Compress | Add-Content "$directory\calls.jsonl"
                    $status = 200; $sessionHeader = ''; $value = @{}
                    if ($headers['x-pe-runtime-service'] -ne 'host') { throw 'Fixture request lost owner header.' }
                    if ($index -eq 0) { $value = @{ jsonrpc = '2.0'; id = 1; result = @{ protocolVersion = '2025-11-25' } }; $sessionHeader = "mcp-session-id: fixture-session`r`n" }
                    else {
                        if ($headers['mcp-session-id'] -ne 'fixture-session' -or $headers['mcp-protocol-version'] -ne '2025-11-25') { throw 'Fixture request lost protocol/session identity.' }
                        if ($index -eq 1) { if (($body | ConvertFrom-Json).method -ne 'notifications/initialized') { throw 'Wrong MCP notification.' }; $status = 202 }
                        elseif ($index -eq 2) {
                            $call = $body | ConvertFrom-Json
                            if ($call.method -ne 'tools/call' -or $call.params.name -ne 'pe_find' -or @($call.params.arguments.PSObject.Properties).Count -ne 0) { throw 'Expected read-only pe_find with empty arguments.' }
                            $map = @{ map = @(@{ id = 'fixture-read' }); sources = @(@{ kind = 'fixture' }); sessions = @() } | ConvertTo-Json -Depth 8 -Compress
                            if ($mode -eq 'malformed-map') { $map = '{}' }
                            $value = @{ jsonrpc = '2.0'; id = 2; result = @{ isError = ($mode -eq 'tool-failed'); content = @(@{ type = 'text'; text = $map }) } }
                        } else { if ($method -ne 'DELETE') { throw 'MCP session was not closed.' }; if ($mode -eq 'close-failed') { $status = 500 } }
                    }
                    $json = $value | ConvertTo-Json -Depth 15 -Compress; $bytes = [Text.Encoding]::UTF8.GetBytes($json)
                    $head = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $status Fixture`r`nContent-Type: application/json`r`nContent-Length: $($bytes.Length)`r`nConnection: close`r`n$sessionHeader`r`n")
                    $stream.Write($head, 0, $head.Length); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush(); $reader.Dispose(); $client.Dispose()
                }
            } finally { $listener.Stop() }
        }
        try {
            $deadline = [datetime]::UtcNow.AddSeconds(15)
            while (!(Test-Path "$fixtureOutput\port.txt") -and [datetime]::UtcNow -lt $deadline -and $job.State -eq 'Running') { Start-Sleep -Milliseconds 100 }
            if (!(Test-Path "$fixtureOutput\port.txt")) { throw 'Owned MCP fixture did not start.' }
            $port = (Get-Content "$fixtureOutput\port.txt" -Raw).Trim()
            $failed = $false
            try { Invoke-GateMcpRead ('http://127.0.0.1:' + $port) $fixtureOutput } catch { $failed = $true }
            $proof = Get-Content "$fixtureOutput\protocol-result.json" -Raw | ConvertFrom-Json
            if ($failed -ne ($mode -ne 'ok') -or ($proof.state -eq 'PROVEN') -ne ($mode -eq 'ok') -or $proof.cleanupFailed -ne ($mode -eq 'close-failed')) { throw "MCP protocol/cleanup result wrong for $mode." }
            $calls = @(Get-Content "$fixtureOutput\calls.jsonl" | ForEach-Object { $_ | ConvertFrom-Json })
            if ($calls.Count -ne 4 -or $calls[3].method -ne 'DELETE') { throw 'MCP fixture was not closed after tool/error response.' }
            $job | Wait-Job -Timeout 5 | Out-Null
            $job | Receive-Job -ErrorAction Stop | Out-Null
            if ($job.State -ne 'Completed') { throw 'MCP fixture did not terminate.' }
        } finally { if ($job.State -eq 'Running') { $job | Stop-Job }; $job | Remove-Job -Force }
    }
    $config = Get-Content $spec -Raw | ConvertFrom-Json
    $plan = [pscustomobject]@{ available = $true; current = $config.previousVersion; latest = $config.candidateVersion; msi = @{ digest = 'sha256:' + $files[2].sha256.ToLowerInvariant(); size = 20 }; blockers = @() }
    AssertCandidate $plan $config 20
    $plan.latest = '3'
    $refused = $false
    try { AssertCandidate $plan $config 20 } catch { $refused = $true }
    if (!$refused) { throw 'Wrong published candidate accepted.' }
    $receipt = [pscustomobject]@{ state = 'ok'; legs = @(@{ name = 'install'; status = 'ok'; exitCode = 0 }, @{ name = 'done'; status = 'ok' }) }
    AssertTerminal $receipt
    $receipt.legs = @(@{ name = 'handoff'; status = 'ok' })
    $refused = $false
    try { AssertTerminal $receipt } catch { $refused = $true }
    if (!$refused) { throw 'Handoff accepted as terminal update.' }
    Assert-GateConsoleEvents @(@{ Window = @{ Displayed = $true }; Ancestry = @(@{ Executable = 'C:\Foreign\console.exe' }) }) 'C:\FixtureProduct'
    $refused = $false
    try { Assert-GateConsoleEvents @(@{ Window = @{ Displayed = $true }; Ancestry = @(@{ Executable = 'C:\FixtureProduct\bin\host\Pe.Host.exe' }) }) 'C:\FixtureProduct' } catch { $refused = $true }
    if (!$refused) { throw 'Final drain allowed a product-owned visible console.' }
    $request = '11111111-2222-3333-4444-555555555555'; $planId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    $rawDirectory = Join-Path $scratch 'raw-receipts'; New-Item -ItemType Directory $rawDirectory | Out-Null
    if ($null -ne (Read-GateUpdateStart $rawDirectory $request $planId)) { throw 'Absent started receipt was observed.' }
    $startedPath = Join-Path $rawDirectory ($request + '.123-456.started.json')
    @{ requestId = $request; key = 'update.apply' } | ConvertTo-Json | Set-Content $startedPath
    if ($null -ne (Read-GateUpdateStart $rawDirectory $request $planId)) { throw 'Observed a handoff before body publication.' }
    $stubIdentity = @{ pid = $PID; processStartUtc = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o') }
    @{ requestId = $request; key = 'update.apply'; body = @{ requestId = $request; planId = $planId; receiptPath = $startedPath; legs = @(); state = 'running'; stub = $stubIdentity } } | ConvertTo-Json -Depth 6 | Set-Content $startedPath
    $journal = New-Item -ItemType Directory ($startedPath + '.legs'); '{"name":"done","status":"ok"}' | Set-Content "$journal\0000000001.json"
    'msi log' | Set-Content ($startedPath + '.msi.log')
    $held = [IO.File]::Open($startedPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try { $started = Read-GateUpdateStart $rawDirectory $request $planId } finally { $held.Dispose() }
    if ($started.body.stub.pid -ne $PID -or !(Test-GateProcessAlive $started.body.stub)) { throw 'Live stub identity was not observed.' }
    $reused = @{ pid = $PID; processStartUtc = [datetime]::UtcNow.AddMinutes(-10).ToString('o') }
    $exited = Start-Process (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -NonInteractive -Command exit 0' -PassThru -WindowStyle Hidden
    $exitedIdentity = @{ pid = $exited.Id; processStartUtc = $exited.StartTime.ToUniversalTime().ToString('o') }; $exited.WaitForExit()
    if ((Test-GateProcessAlive $reused) -or (Test-GateProcessAlive $exitedIdentity)) { throw 'Reused PID or exited stub treated as the live stub.' }
    Save-GateUpdateReceipt $rawDirectory $request "$scratch\raw-receipt"
    foreach ($kept in ($request + '.123-456.started.json'), ($request + '.123-456.started.json.legs\0000000001.json'), ($request + '.123-456.started.json.msi.log')) {
        if (!(Test-Path "$scratch\raw-receipt\$kept")) { throw "Raw receipt group omitted $kept." }
    }
    $refused = $false
    try { Save-GateUpdateReceipt $rawDirectory $planId "$scratch\no-receipt" } catch { $refused = $true }
    if (!$refused) { throw 'Raw receipt group without a started receipt accepted.' }
    function New-UpdateResult {
        [pscustomobject]@{ exitCode = 0; diagnostics = @(); result = [pscustomobject]@{ state = 'ok'; requestId = $request; response = [pscustomobject]@{ requestId = $request; key = 'update.apply'; verdict = 'ok'; result = [pscustomobject]@{ state = 'ok'; requestId = $request; planId = $planId; timingsStatus = 'none'; outcome = [pscustomobject]@{ installation = 'ok'; restoration = 'none'; successor = 'ok' }; legs = @(@{ name = 'install'; status = 'ok'; exitCode = 0 }, @{ name = 'done'; status = 'ok' }) } } } }
    }
    if (!(Test-GateUpdateResult (New-UpdateResult) $request $planId)) { throw 'Successful SDK update result refused.' }
    $breaks = @(
        { param($e) $e.result.response.result.outcome.successor = 'failed' },
        { param($e) $e.result.response.result.timingsStatus = 'failed' },
        { param($e) $e.result.response.result.timingsStatus = 'published' },
        { param($e) $e.exitCode = 1 }, { param($e) $e.diagnostics = @(@{ code = 'update.recovery-incomplete' }) }, { param($e) $e.result.state = 'failed' },
        { param($e) $e.result.requestId = $planId }, { param($e) $e.result.response.requestId = $planId }, { param($e) $e.result.response.key = 'op.other' },
        { param($e) $e.result.response.verdict = 'abandoned' }, { param($e) $e.result.response.result.planId = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee' },
        { param($e) $e.result.response.result.requestId = $planId }, { param($e) $e.result.response.result.outcome.installation = 'none' },
        { param($e) $e.result.response.result.state = 'running' }, { param($e) $e.result.response.result.legs = @(@{ name = 'handoff'; status = 'ok' }) },
        { param($e) $e.result.response.result.legs += @{ name = 'successor'; status = 'warning' } })
    foreach ($break in $breaks) {
        $envelope = New-UpdateResult; & $break $envelope
        if (Test-GateUpdateResult $envelope $request $planId) { throw "Unsuccessful SDK update result accepted: $break" }
    }
    $refused = $false
    try { Read-GateUpdateStart $rawDirectory $request 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee' | Out-Null } catch { $refused = $true }
    if (!$refused) { throw 'Wrong plan accepted by raw receipt observer.' }
    'x' | Set-Content (Join-Path $rawDirectory ($request + '.789-0.started.json'))
    $refused = $false
    try { Read-GateUpdateStart $rawDirectory $request $planId | Out-Null } catch { $refused = $true }
    if (!$refused) { throw 'Ambiguous started receipt accepted.' }
    $xml = [xml](Get-Content $wsb -Raw)
    $maps = @($xml.Configuration.MappedFolders.MappedFolder)
    if ($maps.Count -ne 2 -or $maps[0].ReadOnly -ne 'true' -or $maps[1].ReadOnly -ne 'false' -or $maps[0].SandboxFolder -ne 'C:\GateInput' -or $maps[1].SandboxFolder -ne 'C:\GateEvidence' -or $xml.Configuration.ClipboardRedirection -ne 'Disable') { throw 'Unsafe Sandbox mappings.' }
    'corrupt' | Set-Content $files[0].path
    $refused = $false
    try { & "$PSScriptRoot\Prepare.ps1" -Spec $spec -RunDirectory "$scratch\bad" | Out-Null } catch { $refused = $_.Exception.Message -like 'Input hash mismatch:*' }
    if (!$refused -or (Test-Path "$scratch\bad")) { throw 'Corrupt release must refuse before staging.' }
    'PASS: syntax, safe mappings, mandatory pinned VC++ staging/invocation and refusal boundaries; real HTTP MCP init/pe_find/DELETE with owner/session headers, malformed tool/map and cleanup failure handling. No Sandbox or installer executed.'
} finally {
    $resolved = [IO.Path]::GetFullPath($scratch)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (!$resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Cleanup escaped temporary directory.' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
