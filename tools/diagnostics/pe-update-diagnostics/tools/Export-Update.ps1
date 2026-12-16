# Windows PowerShell 5.1. Only the selected update is read. Never copy free-form log messages.
[CmdletBinding()]
param(
    [ValidatePattern('^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?$')]
    [string]$Request,
    [string]$Destination
)
$ErrorActionPreference = 'Stop'
if (!$Destination) {
    $homeDir = (Get-Item -LiteralPath $PSScriptRoot).Parent.Parent.Parent.FullName
    $Destination = Join-Path $homeDir 'Diagnostics'
}
$root = Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\sessions\receipts\_update'
$hits = @(Get-ChildItem -LiteralPath $root -File -Filter "$Request*.started.json" |
    Sort-Object LastWriteTimeUtc -Descending)
if (!$hits.Count) { throw "No update receipt found for '$Request' on this computer." }
if ($Request -and $hits.Count -gt 1) { throw 'Multiple receipts match. Specify a unique request ID.' }
$file = $hits[0].FullName
function Read-UpdateData([string]$Path) {
    Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}
$start = Read-UpdateData $file
$id = ([guid]$start.requestId).ToString()
if ($start.key -ne 'update.apply' -or !$hits[0].Name.StartsWith("$id.")) { throw 'Wrong update receipt.' }
$manifest = Join-Path $env:LOCALAPPDATA 'Positive Energy\Pe.Tools\product.payloads.json'
$legs = @($start.body.legs | Where-Object { $_ })
if (Test-Path -LiteralPath "$file.legs") {
    $legs += @(Get-ChildItem -LiteralPath "$file.legs" -Filter '*.json' -File |
        Sort-Object Name | ForEach-Object { Read-UpdateData $_.FullName })
} elseif (Test-Path -LiteralPath "$file.legs.jsonl") {
    $legs += @(Get-Content -LiteralPath "$file.legs.jsonl" -Encoding UTF8 | Where-Object { $_ } | ConvertFrom-Json)
}
$timing = $null
if (Test-Path -LiteralPath "$file.timings.json") {
    $timing = Read-UpdateData "$file.timings.json"
    if ($timing.requestId -ne $id) { throw 'Wrong timing receipt.' }
}
$log = "$file.msi.log"
$markers = [Collections.Generic.List[object]]::new()
$notes = @{}
$gaps = [Collections.Generic.List[object]]::new()
if (Test-Path -LiteralPath $log) {
    # Action boundaries distinguish the incoming MSI from the nested uninstall.
    $pattern = '^Action (start|ended) ([\d:]+): ([A-Za-z0-9_]+)\.(?: Return value (\d+))?|^MSI \([cs]\) \(([\dA-F:]+)\) \[([\d:]+)\]: (RESTART MANAGER|Restart Manager|FilesInUse|Note: 1: \d+|Error \d+|Product: .*? -- Error \d+)'
    Select-String -LiteralPath $log -Pattern $pattern | ForEach-Object {
        $g = $_.Matches[0].Groups
        if ($g[1].Success) {
            $markers.Add(@($_.LineNumber, $g[2].Value, $g[1].Value, $g[3].Value, $g[4].Value))
        } elseif ($g[7].Value -like 'Note:*') {
            $notes[$g[7].Value]++
        } else {
            $markers.Add(@($_.LineNumber, $g[6].Value, $g[5].Value, ($g[7].Value -replace '^Product: .*? -- ','')))
        }
    }
    # Time gaps inside validation can otherwise disappear into the single MSI total.
    $validating = $false
    $lineNo = 0
    foreach ($line in [IO.File]::ReadLines($log, [Text.Encoding]::Default)) {
        $lineNo++
        if ($line.StartsWith('Action ')) {
            if ($line -match '^Action (start|ended) [\d:]+: InstallValidate\.') {
                $validating = $Matches[1] -eq 'start'
                $prev = $null
                $prevMs = $null
            }
        } elseif ($validating -and $line -match '^MSI \([cs]\) \([\dA-F:]+\) \[(\d+):(\d+):(\d+):(\d+)\]: (.*)$') {
            $ms = (([int]$Matches[1]*60 + [int]$Matches[2])*60 + [int]$Matches[3])*1000 + [int]$Matches[4]
            $kind = 'other'
            if ($Matches[5] -match '^(Component:|RESTART MANAGER|Note: 1: \d+|FilesInUse|Feature:|PROPERTY CHANGE|File:|Error \d+)') { $kind = $Matches[1] }
            if ($null -ne $prevMs) {
                $delta = $ms - $prevMs
                if ($delta -lt -43200000) { $delta += 86400000 }
                # Local milliseconds after midnight. The duration accounts for midnight rollover.
                if ($delta -ge 1000) { $gaps.Add(@($lineNo,$delta,$prev,$kind,$prevMs,$ms)) }
            }
            $prev = $kind
            $prevMs = $ms
        }
    }
}
function Get-UpdateTime($Value) {
    if ($Value -is [datetime]) { return $Value.ToUniversalTime().ToString('o') }
    if ($Value -is [string] -and $Value -match '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)$') {
        return ([datetimeoffset]$Value).UtcDateTime.ToString('o')
    }
}
function Get-UpdateNumber($Value) {
    if ($Value -is [int] -or $Value -is [long]) { return $Value }
}
$started = Get-UpdateTime $start.startedUtc
if (!$started) { throw 'Invalid start time.' }
$safeLegs = @(foreach ($leg in $legs) {
    if ($leg.name -isnot [string] -or $leg.status -isnot [string]) { continue }
    # Reopen names can contain the full path of a document.
    $step = $leg.name.Split(':')[0]
    if ($step -notin 'admission','failure','timings','download','stop','handoff','install','relaunch','reopen','restore','successor','done') { continue }
    if ($leg.status -notin 'ok','warning','refused','started','failed','none','skipped','unproven','unobserved','waiting','incomplete','abandoned') { continue }
    $time = Get-UpdateTime $leg.observedAtUtc
    if ($time) { [ordered]@{name=$step;status=$leg.status;exitCode=Get-UpdateNumber $leg.exitCode;observedAtUtc=$time} }
})
$safePhases = @(foreach ($row in $timing.timings) {
    if ($row.phase -isnot [string] -or $row.status -isnot [string]) { continue }
    if ($row.phase -notin 'download','package-digest','handoff-wait','windows-installer','host-start','file-removal','file-copy','package-verification','revit-sdk-bridge-ready','document-reopen','first-run-unpack','tray-window-ready','revit-add-in-ready','revit-exit') { continue }
    if ($row.status -in 'measured','failed','skipped','unobserved') {
        [ordered]@{phase=$row.phase;status=$row.status;durationMs=Get-UpdateNumber $row.durationMs}
    }
})
$safeActions = @(foreach ($row in $timing.installerActions) {
    if ($row.name -is [string] -and $row.name -in 'InstallValidate','ProcessComponents','RemoveFiles','InstallFiles','InstallFinalize','CostFinalize','WriteRegistryValues','RemoveRegistryValues','RemoveExistingProducts','InstallInitialize','AppSearch','FileCost','Other') {
        [ordered]@{name=$row.name;durationMs=Get-UpdateNumber $row.durationMs}
    }
})
$version = if (Test-Path -LiteralPath $manifest) { (Read-UpdateData $manifest).version }
$events = @()
$eventStatus = 'checked'
try {
    $at = ([datetimeoffset]$started).LocalDateTime
    $end = if ($safeLegs.Count -and $safeLegs[-1].name -eq 'done') { ([datetimeoffset]$safeLegs[-1].observedAtUtc).LocalDateTime } else { $at.AddHours(1) }
    $events = @(Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='MsiInstaller'; StartTime=$at.AddMinutes(-1); EndTime=$end.AddMinutes(1)} -ErrorAction Stop |
        Where-Object { $_.Message -match 'Pe\.Tools' } | ForEach-Object {
            [ordered]@{at=$_.TimeCreated.ToUniversalTime().ToString('o'); eventId=$_.Id; level=$_.Level}
        })
} catch { $eventStatus = if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { 'empty' } else { 'unavailable' } }
# The SDK stopwatch includes suspended time. Keep only transition IDs and UTC
# timestamps during this update, never wake sources, event messages or history.
$powerEvents = @()
$powerStatus = 'unavailable'
if ($safeLegs.Count -and $safeLegs[-1].name -eq 'done' -and $end -gt $at -and $end -le $at.AddHours(24)) {
    try {
        $powerEvents = @(Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-Power'; Id=42,107,506,507; StartTime=$at; EndTime=$end} -ErrorAction Stop |
            Sort-Object TimeCreated | ForEach-Object {
                [ordered]@{at=$_.TimeCreated.ToUniversalTime().ToString('o'); eventId=$_.Id}
            })
        $powerStatus = 'checked'
    } catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $powerStatus = 'empty' } }
}
$report = [ordered]@{
    requestId=$id; computer=$env:COMPUTERNAME; windowsUser=$env:USERNAME
    installedVersion=$(if ($version -is [string] -and $version -match '^\d+\.\d+\.\d+$') { $version })
    startedUtc=$started
    legs=$safeLegs
    phases=$safePhases
    actions=$safeActions
    msiLogPresent=(Test-Path -LiteralPath $log); markers=$markers
    noteCounts=$notes; validationGaps=$gaps
    windowsEvents=$events; eventStatus=$eventStatus
    powerEvents=$powerEvents; powerStatus=$powerStatus
}
$null = [IO.Directory]::CreateDirectory($Destination)
$name = 'pe-update-{0}-{1}-{2}.json' -f $env:COMPUTERNAME,$id,(Get-Date -Format 'yyyyMMdd-HHmmssfff')
$path = Join-Path $Destination $name
$report | ConvertTo-Json -Depth 6 | Out-File -LiteralPath $path -Encoding utf8 -NoClobber
Write-Output "DONE - $path ($($markers.Count) installer markers)"
