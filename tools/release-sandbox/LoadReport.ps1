# Reads a load report with the reader an install shipped, found through its manifest. No checkout, host or .NET runtime is needed.
# Without -Report it reads a made-up one. The result holds counts only, so a real report leaks nothing into evidence.
param([Parameter(Mandatory)][string]$InstalledRoot, [Parameter(Mandatory)][string]$Output, [string]$Report)
$ErrorActionPreference = 'Stop'
$sdkSandbox = if ($env:PE_SDK_RELEASE_SANDBOX -and (Test-Path -LiteralPath $env:PE_SDK_RELEASE_SANDBOX -PathType Container)) { $env:PE_SDK_RELEASE_SANDBOX } elseif (Test-Path -LiteralPath "$PSScriptRoot\Machine.ps1" -PathType Leaf) { $PSScriptRoot } else {
  $pin = (Get-Content -Raw "$PSScriptRoot\..\..\global.json" | ConvertFrom-Json).'msbuild-sdks'.'Pe.Revit.Sdk'
  $nuget = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.nuget\packages' }
  Join-Path $nuget "pe.revit.sdk\$($pin.ToLowerInvariant())\tools\release-sandbox"
}
if (!(Test-Path -LiteralPath "$sdkSandbox\Machine.ps1" -PathType Leaf)) { throw "SDK release-sandbox not found at $sdkSandbox" }
. "$sdkSandbox\Machine.ps1"
$scratch = Join-Path $InstalledRoot 'scratch'; $hadScratch = Test-Path -LiteralPath $scratch
$work = (New-Item -ItemType Directory -Force (Join-Path $scratch "pe-load-report-$([guid]::NewGuid().ToString('N'))")).FullName
try {
  if (!$Report) {
    $Report = "$work\sample.r10"
    $made = Invoke-Tool "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\SampleReport.ps1", '-Path', $Report)
    Need ($made.exitCode -eq 0) "The sample report was not written: $($made.stderr)"
  }
  $reader = (Read-Json "$InstalledRoot\product.payloads.json").payloads | Where-Object { $_.type -eq 'VersionedApp' -and $_.name -eq 'rhvac' }
  $executable = "$InstalledRoot\bin\rhvac\$($reader.entry)"
  Need ($reader -and (Test-Path -LiteralPath $executable -PathType Leaf)) "The install ships no load report reader at $executable"
  [IO.File]::WriteAllText("$work\request.json", (@{ filePath = $Report } | ConvertTo-Json))
  $run = Invoke-Tool $executable @('--lane', 'installed', '--root', $InstalledRoot, 'inspect', '--input', "$work\request.json", '--output', "$work\read.json")
  Need ($run.exitCode -eq 0) "The reader exited $($run.exitCode): $($run.stderr)"
  # ConvertFrom-Json in Windows PowerShell refuses the size of a real report.
  Add-Type -AssemblyName System.Web.Extensions
  $json = [Web.Script.Serialization.JavaScriptSerializer]::new(); $json.MaxJsonLength = [int]::MaxValue
  $read = $json.DeserializeObject([IO.File]::ReadAllText("$work\read.json"))
  Need ($read['source']['sha256'] -eq (Get-FileHash -LiteralPath $Report).Hash) 'The reader read other bytes than the report'
  Need ($read['tables'].ContainsKey('Room') -and @($read['tables']['System']['rows']).Count) 'The reader found no rooms table or no systems'
  $left = @(Get-ChildItem "$scratch\pe-rhvac-*" -ErrorAction SilentlyContinue)
  Need (!$left.Count) "The reader left $($left.Count) working folders in scratch"
  $result = [pscustomobject]@{
    proven = $true; reader = $executable; readerSha256 = (Get-FileHash -LiteralPath $executable).Hash; dotnetInstalled = Test-Path "$env:ProgramFiles\dotnet"
    tables = $read['tables'].Count; rooms = @($read['tables']['Room']['rows']).Count; systems = @($read['tables']['System']['rows']).Count
  }
  Save-Json $result $Output
  $result
} catch { Save-Json @{ proven = $false; error = $_.Exception.Message } $Output; throw }
finally {
  Remove-Item -LiteralPath $work -Recurse -Force
  if (!$hadScratch -and !(Get-ChildItem -LiteralPath $scratch -Force)) { Remove-Item -LiteralPath $scratch }
}
