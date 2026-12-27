# Proves on any Windows machine, without installing anything, that the lifecycle's judgments can fail.
$ErrorActionPreference = 'Stop'
$sdkSandbox = if ($env:PE_SDK_RELEASE_SANDBOX -and (Test-Path -LiteralPath $env:PE_SDK_RELEASE_SANDBOX -PathType Container)) { $env:PE_SDK_RELEASE_SANDBOX } else {
  $pin = (Get-Content -Raw "$PSScriptRoot\..\..\global.json" | ConvertFrom-Json).'msbuild-sdks'.'Pe.Revit.Sdk'
  $nuget = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.nuget\packages' }
  Join-Path $nuget "pe.revit.sdk\$($pin.ToLowerInvariant())\tools\release-sandbox"
}
if (!(Test-Path -LiteralPath "$sdkSandbox\Machine.ps1" -PathType Leaf)) { throw "SDK release-sandbox not found at $sdkSandbox" }
. "$sdkSandbox\Machine.ps1"
function Refused([string]$What, [scriptblock]$Body, [string]$Message) {
  try { $null = & $Body } catch { Need ($_.Exception.Message -match $Message) "$What was refused for another reason: $($_.Exception.Message)"; return }
  throw "$What was accepted"
}
foreach ($script in Get-ChildItem $PSScriptRoot -Filter *.ps1) {
  $errors = $null
  $null = [Management.Automation.Language.Parser]::ParseFile($script.FullName, [ref]$null, [ref]$errors)
  Need (!$errors.Count) "$($script.Name): $($errors | Out-String)"
}

$install = 'C:\Users\u\AppData\Local\Positive Energy\Pe.Tools'
$commands = @{ old = @('-EncodedCommand OLD'); candidate = @('-EncodedCommand NEW') }
$owner = {
  param($version, [string[]]$images, $line)
  $chain = @($images | ForEach-Object { [pscustomobject]@{ Executable = $_; CommandLine = $line } })
  Get-WindowOwner ([pscustomobject]@{ InstalledVersion = $version; Ancestry = $chain }) $install @('0.7.47') $commands
}
$shell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'; $msiexec = 'C:\Windows\System32\msiexec.exe'
foreach ($case in @(
    , @('old', '0.7.47', @($shell, "$install\bin\host\Pe.Host.exe"), '')
    , @('candidate', '0.7.54', @($shell, "$install\apps\host\Pe.Host.exe"), '')
    , @('candidate', $null, @("$install\apps\runtime\node.exe"), '')
    , @('old', '0.7.52', @($shell, $msiexec), 'powershell.exe -EncodedCommand OLD')
    , @('candidate', '0.7.47', @($shell, $msiexec), 'powershell.exe -EncodedCommand NEW')
    , @('unattributed', '0.7.47', @($shell, $msiexec), 'powershell.exe -EncodedCommand OTHER')
    , @($null, '0.7.52', @('C:\Windows\System32\cmd.exe'), 'cmd /c pause')
  )) {
  $found = & $owner $case[1] $case[2] $case[3]
  Need ($found -eq $case[0]) "A window from $($case[2] -join ' < ') with $($case[1]) installed belongs to '$found', expected '$($case[0])'"
}

$expected = @{ 'bin/a.exe' = 'A'; 'bin/b.dll' = 'B' }
$different = Compare-Tree $expected @{ 'bin/a.exe' = 'changed'; 'stale.exe' = 'C' }
Need (($different -join ' ') -eq 'bin/a.exe bin/b.dll stale.exe') "Changed, missing and extra files gave: $($different -join ' ')"
Need (!(Compare-Tree $expected $expected.Clone()).Count) 'Equal trees differ'

$manifest = Get-Content -Raw "$PSScriptRoot\..\..\product.payloads.json" | ConvertFrom-Json
$required = @(Get-RequiredFiles $manifest)
$needed = @('shims/pe-revit.exe', 'shims/Pe.Revit.Seat.Worker.exe') + @($manifest.years | ForEach-Object { "Addins/$_/Pe.App.addin"; "Addins/$_/Pe.App/Pe.App.dll" })
$absent = @($needed | Where-Object { $_ -notin $required })
Need ($manifest.years.Count -and !$absent.Count) "Not required: $($absent -join ', ')"
Refused 'An unknown payload type' { Get-RequiredFiles ([pscustomobject]@{ payloads = @([pscustomobject]@{ type = 'New'; name = 'x' }) }) } 'Unknown payload type New'

$local = 'C:\Users\u\AppData\Local'; $root = $install; $sdk = 'C:\Users\u\AppData\Local\Pe.Revit.Sdk'
Need (!(Select-Leftover @('C:\old') @('C:\old', $root, $sdk, "$root\state", "$root\logs")).Count) 'User data counted as a leftover'
$left = Select-Leftover @('C:\old') @('C:\old', "$root\bin", "$root\state-old", 'HKEY_CURRENT_USER\Software\Pe.New')
Need ($left.Count -eq 3) "Three leftovers gave: $($left -join ', ')"

Refused 'A released version' { & "$PSScriptRoot\TagGuard.ps1" -Version '0.7.47' -Repository 'positive-energy-labs/Pe.Tools' } 'v0\.7\.47 is already released'
$null = & "$PSScriptRoot\TagGuard.ps1" -Version '0.0.1' -Repository 'positive-energy-labs/Pe.Tools'
'PASS: syntax, window owners, file comparison, required files, leftovers and the released-version refusal.'
