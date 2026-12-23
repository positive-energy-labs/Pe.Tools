# Reads and rewrites MSI databases through Windows Installer's own automation interface.
function Invoke-Com($Object, [Reflection.BindingFlags]$Kind, [string]$Name, [object[]]$Arguments) {
  # COM refuses the wrapper PowerShell puts around values that came through a pipeline.
  if ($Arguments) { $Arguments = [object[]]@(foreach ($value in $Arguments) { if ($null -eq $value) { $null } else { $value.PSObject.BaseObject } }) }
  return , $Object.GetType().InvokeMember($Name, $Kind, $null, $Object, $Arguments)
}
function Open-MsiDatabase([string]$Path, [int]$Mode) {
  $installer = New-Object -ComObject WindowsInstaller.Installer
  return Invoke-Com $installer InvokeMethod OpenDatabase @($Path, $Mode)
}
function Read-MsiRows($Database, [string]$Sql, [int]$Columns) {
  $view = Invoke-Com $Database InvokeMethod OpenView @($Sql)
  $null = Invoke-Com $view InvokeMethod Execute $null
  while ($record = Invoke-Com $view InvokeMethod Fetch $null) {
    , @(1..$Columns | ForEach-Object { Invoke-Com $record GetProperty StringData @($_) })
  }
  $null = Invoke-Com $view InvokeMethod Close $null
}
function Write-MsiRow($Database, [string]$Sql, [string]$Stream) {
  $view = Invoke-Com $Database InvokeMethod OpenView @($Sql)
  $arguments = $null
  if ($Stream) {
    $record = Invoke-Com (New-Object -ComObject WindowsInstaller.Installer) InvokeMethod CreateRecord @(1)
    $null = Invoke-Com $record InvokeMethod SetStream @(1, $Stream)
    $arguments = @($record)
  }
  $null = Invoke-Com $view InvokeMethod Execute $arguments
  $null = Invoke-Com $view InvokeMethod Close $null
}
function Close-Msi {
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}

# The exact PowerShell command lines an MSI runs, so a console window can be traced to the package that opened it.
function Read-InstallerCommands([string]$Msi) {
  $database = Open-MsiDatabase $Msi 0
  $properties = @{}
  Read-MsiRows $database 'SELECT `Property`,`Value` FROM `Property`' 2 | ForEach-Object { $properties[$_[0]] = $_[1] }
  $commands = @(Read-MsiRows $database 'SELECT `Action`,`Target` FROM `CustomAction`' 2 | Where-Object { $_[1] -match '-EncodedCommand ' } | ForEach-Object {
      $arguments = $_[1].Substring($_[1].IndexOf(' -'))
      foreach ($name in [regex]::Matches($arguments, '\[(\w+)\]')) { $arguments = $arguments.Replace($name.Value, $properties[$name.Groups[1].Value]) }
      $arguments.Trim().Trim('"')
    })
  $database = $null; Close-Msi
  return , $commands
}

# Turns the candidate into a later release without packing again. The host reports the version in the installed
# product.payloads.json, so that one file is replaced through an added cabinet. ProductCode, PackageCode and
# ProductVersion change too, which is what makes Windows Installer run a real major upgrade.
function New-LaterMsi([string]$Source, [string]$Manifest, [string]$Version, [string]$Target, [switch]$Failing) {
  $work = New-Item -ItemType Directory -Force "$Target.work"
  Copy-Item -LiteralPath $Source -Destination $Target
  Set-ItemProperty -LiteralPath $Target -Name IsReadOnly -Value $false
  $database = Open-MsiDatabase $Target 1
  $files = @(Read-MsiRows $database 'SELECT `File`,`FileName`,`Sequence` FROM `File`' 3)
  $key = @($files | Where-Object { $_[1].Split('|')[-1] -eq 'product.payloads.json' })
  Need ($key.Count -eq 1) "Found $($key.Count) product manifests in the MSI"
  $key = $key[0][0]
  $sequence = 1 + ($files | ForEach-Object { [int]$_[2] } | Measure-Object -Maximum).Maximum
  $disk = 1 + (Read-MsiRows $database 'SELECT `DiskId`,`LastSequence` FROM `Media`' 2 | ForEach-Object { [int]$_[0] } | Measure-Object -Maximum).Maximum
  $text = [regex]::new('("version": *")[^"]+').Replace([IO.File]::ReadAllText($Manifest), "`${1}$Version", 1)
  $file = Join-Path $work.FullName $key
  [IO.File]::WriteAllText($file, $text)
  & "$env:SystemRoot\System32\makecab.exe" /D CompressionType=MSZIP $file "$work\later.cab" | Out-Null
  Need ($LASTEXITCODE -eq 0) 'makecab failed'
  Write-MsiRow $database "INSERT INTO ``Media`` (``DiskId``,``LastSequence``,``Cabinet``) VALUES ($disk,$sequence,'#later.cab')"
  Write-MsiRow $database 'INSERT INTO `_Streams` (`Name`,`Data`) VALUES (''later.cab'',?)' "$work\later.cab"
  Write-MsiRow $database "UPDATE ``File`` SET ``Sequence``=$sequence,``FileSize``=$((Get-Item $file).Length) WHERE ``File``='$key'"
  $hash = Invoke-Com (New-Object -ComObject WindowsInstaller.Installer) InvokeMethod FileHash @($file, 0)
  $parts = 1..4 | ForEach-Object { "``HashPart$_``=$(Invoke-Com $hash GetProperty IntegerData @($_))" }
  Write-MsiRow $database "UPDATE ``MsiFileHash`` SET $($parts -join ',') WHERE ``File_``='$key'"
  Write-MsiRow $database "UPDATE ``Property`` SET ``Value``='$Version' WHERE ``Property``='ProductVersion'"
  Write-MsiRow $database "UPDATE ``Property`` SET ``Value``='$([guid]::NewGuid().ToString('B').ToUpperInvariant())' WHERE ``Property``='ProductCode'"
  if ($Failing) {
    # 1061 is a deferred inline JScript action, so it fails after the files are replaced and forces a rollback.
    $finalize = @(Read-MsiRows $database "SELECT ``Action``,``Sequence`` FROM ``InstallExecuteSequence`` WHERE ``Action``='InstallFinalize'" 2)[0][1]
    Write-MsiRow $database "INSERT INTO ``CustomAction`` (``Action``,``Type``,``Target``) VALUES ('PeProofFail',1061,'throw new Error(1, ""installer proof"");')"
    Write-MsiRow $database "INSERT INTO ``InstallExecuteSequence`` (``Action``,``Condition``,``Sequence``) VALUES ('PeProofFail','NOT REMOVE~=""ALL""',$([int]$finalize - 1))"
  }
  $summary = Invoke-Com $database GetProperty SummaryInformation @(1)
  $null = Invoke-Com $summary SetProperty Property @(9, [guid]::NewGuid().ToString('B').ToUpperInvariant())
  $null = Invoke-Com $summary InvokeMethod Persist $null
  $null = Invoke-Com $database InvokeMethod Commit $null
  $summary = $null; $database = $null; $hash = $null; Close-Msi
  Remove-Item -LiteralPath $work.FullName -Recurse
}
