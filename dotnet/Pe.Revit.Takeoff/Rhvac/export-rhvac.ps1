# JSON -> RHVAC .r10 engine: insert lane (takeoff export), edit lane (update/delete by room PK),
# and sync lane (system seeding + inserts + updates + deletes in one pass).
# See README.md in this folder for the format spec.
#
# ASCII ONLY: the 32-bit lane runs PowerShell 5.1, which parses these scripts under the ANSI
# codepage -- any non-ASCII character breaks parsing. Keep every script in this folder ASCII-only.
#
# MUST run 32-bit (r10 files are Access 97 Jet; only the WOW64 Jet driver opens them):
#   C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe -File export-rhvac.ps1 `
#       -RoomsJson rooms.json -Template project.r10 -Output out.r10     # insert new rooms
#   C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe -File export-rhvac.ps1 `
#       -EditsJson edits.json -Source project.r10 -Output out.r10       # edit existing rooms
#   C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe -File export-rhvac.ps1 `
#       -SyncJson sync.json -Source project.r10 -Output out.r10 -ResultJson result.json
#
# RoomsJson is a System.Text.Json serialization of Pe.Revit.Takeoff.Rhvac.RhvacRoom[]
# (PascalCase properties, enums as ints). EditsJson is
#   { "updates": [ <RhvacRoom shape + "Identifier": <Room autonumber PK>> ], "deletes": [ <PK> ] }
# SyncJson is
#   { "systems": [ { "Number": <int>, "Name": <string> } ],   # seeded before rooms land
#     "inserts": [ <RhvacRoom shape> ],                        # new rooms
#     "updates": [ <RhvacRoom shape + Identifier> ],
#     "deletes": [ <PK> ],
#     "deleteUntouchedSeedRoom": <bool> }                      # the template's blank Room
# and writes -ResultJson: fileIdentity, seeded systems, inserted number -> Identifier, the seed-room
# decision, and assembly fallbacks. Sync order is fixed: systems -> inserts -> updates -> deletes ->
# seed room. The seed room goes LAST because the insert lane clones assembly code fields out of the
# rows already in the file, and in the firm template the seed room is the only such row.
#
# Updates patch only the cells whose modeled value changed; the file remains truth for everything the
# editor does not model (overhangs, shading, temperature differences...). An update that would have to
# change such a value prints one "REFUSED: ..." line and exits 2. Deletes refuse if duct-design rows
# reference the room (see README).
# Every lane copies the input file and writes the copy; the original is never written in place.
#
# Assembly resolution, in order: (1) a row already in the target file using that assembly Name --
# its Manual-J code fields are cloned; (2) assembly-presets.json next to this script (a SHIM
# catalog, see its header); (3) neither -- the room's whole category is written as one explicit zero
# row and the room+category is reported as a fallback (an update refuses instead). The lane never
# invents code fields.
[CmdletBinding(DefaultParameterSetName = 'Insert')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Insert')][string]$RoomsJson,
    [Parameter(Mandatory, ParameterSetName = 'Insert')][string]$Template,
    [Parameter(Mandatory, ParameterSetName = 'Edit')][string]$EditsJson,
    [Parameter(Mandatory, ParameterSetName = 'Edit')]
    [Parameter(Mandatory, ParameterSetName = 'Sync')][string]$Source,
    [Parameter(Mandatory, ParameterSetName = 'Sync')][string]$SyncJson,
    [Parameter(ParameterSetName = 'Sync')][string]$ResultJson,
    [Parameter(Mandatory)][string]$Output
)

Add-Type -AssemblyName System.Data
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Run under 32-bit PowerShell (SysWOW64); the Jet driver is 32-bit only.' }
$ansi = [Text.Encoding]::Default
$lane = $PSCmdlet.ParameterSetName
$isEdit = $lane -eq 'Edit'
$isSync = $lane -eq 'Sync'

# --- VB6 variant array blob codec (spec in README.md) ---

function Read-Serialized([object]$raw) {
    if ($null -eq $raw -or $raw -is [DBNull] -or $raw.Length -eq 0) { return $null }
    $bytes = [byte[]]$raw
    if ($bytes.Length -ge 16 -and [BitConverter]::ToUInt16($bytes, 6) -eq 1) {
        $variantType = [BitConverter]::ToUInt16($bytes, 4)
        $count = [BitConverter]::ToInt32($bytes, 8)
        $offset = 16
        $values = [Collections.Generic.List[object]]::new()
        for ($item = 0; $item -lt $count; $item++) {
            switch ($variantType) {
                0x2003 { [void]$values.Add([BitConverter]::ToInt32($bytes, $offset)); $offset += 4 }
                0x2004 { [void]$values.Add([BitConverter]::ToSingle($bytes, $offset)); $offset += 4 }
                0x2008 {
                    $length = [BitConverter]::ToUInt16($bytes, $offset)
                    $offset += 2
                    [void]$values.Add($ansi.GetString($bytes, $offset, $length))
                    $offset += $length
                }
                0x200B { [void]$values.Add([BitConverter]::ToInt16($bytes, $offset)); $offset += 2 }
                default { throw ('Unsupported variant type 0x{0:X4}' -f $variantType) }
            }
        }
        return [pscustomobject]@{ VariantType = $variantType; Values = @($values) }
    }
    $text = $ansi.GetString($bytes)
    $separator = $text.IndexOf('q')
    if ($separator -lt 1) { throw "Unknown serialized value '$text'" }
    $type = [int]$text.Substring(0, $separator)
    $scalar = $text.Substring($separator + 1)
    $value = switch ($type) {
        3 { [int]::Parse($scalar, [Globalization.CultureInfo]::InvariantCulture) }
        4 { [single]::Parse($scalar, [Globalization.CultureInfo]::InvariantCulture) }
        8 { $scalar }
        11 { if ([bool]::Parse($scalar)) { [int16]-1 } else { [int16]0 } }
        default { throw "Unsupported scalar type $type" }
    }
    return [pscustomobject]@{ VariantType = 0x2000 + $type; Values = @($value) }
}

function Write-Serialized([uint16]$variantType, [object[]]$values) {
    if ($values.Count -eq 0) { throw 'Cannot write an empty array' }
    $stream = [IO.MemoryStream]::new()
    $writer = [IO.BinaryWriter]::new($stream)
    $writer.Write([int]($values.Count - 1))
    $writer.Write($variantType)
    $writer.Write([uint16]1)
    $writer.Write([int]$values.Count)
    $writer.Write([int]0)
    foreach ($value in $values) {
        switch ($variantType) {
            0x2003 { $writer.Write([int]$value) }
            0x2004 { $writer.Write([single]$value) }
            0x2008 {
                $encoded = $ansi.GetBytes([string]$value)
                if ($encoded.Length -gt [uint16]::MaxValue) { throw 'String is too long' }
                $writer.Write([uint16]$encoded.Length)
                $writer.Write($encoded)
            }
            0x200B { $writer.Write([int16]$value) }
            default { throw ('Unsupported variant type 0x{0:X4}' -f $variantType) }
        }
    }
    $writer.Dispose()
    return ,$stream.ToArray()
}

# --- Column groups: material columns cloned from the seed row, geometry overridden per room ---

$materialColumns = @{
    Floor = @('FloorDescription', 'FloorConstructionMaterial', 'FloorCategory', 'FloorSealedCrawlSpace',
        'FloorCrawlSpaceWallUValue', 'FloorRadiant', 'FloorOptions', 'FloorSTD', 'FloorWTD')
    Roof = @('RoofDescription', 'RoofConstructionMaterial', 'RoofCategory', 'RoofCLTDIndex',
        'RoofDirection', 'RoofOptions', 'RoofSTD', 'RoofWTD')
    Wall = @('WallDescription', 'WallConstructionMaterial', 'WallGroupCode', 'WallCategory',
        'WallAboveGradeUValue', 'WallSTD', 'WallWTD')
    Glass = @('GlassDescription', 'GlassConstructionMaterial', 'GlassGlazingArrangement',
        'GlassExternalShadeScreenCoverage', 'GlassInternalShadeScreenType', 'GlassInternalShadeScreenCoverage',
        'GlassInsectScreenType', 'GlassInsectScreenCoverage', 'GlassGeometryType', 'GlassGroundReflectance',
        'GlassSkyLight', 'GlassOverhangProjection', 'GlassOverhangOffset', 'GlassUserShadeScreenCoefficient',
        'GlassUserSkylightTilt')
    Door = @('DoorDescription', 'DoorConstructionMaterial')
}

# Geometry/override columns per category (material columns above are cloned from seed rows).
$geometryColumns = @{
    Floor = @('FloorUValue', 'FloorLength', 'FloorWidth', 'FloorPerimeter')
    Roof = @('RoofUValue', 'RoofLength', 'RoofWidth')
    Wall = @('WallUValue', 'WallLength', 'WallHeight', 'WallDirection')
    Glass = @('GlassUValue', 'GlassSHGC', 'GlassWidth', 'GlassHeight', 'GlassReference', 'GlassOccurrences')
    Door = @('DoorUValue', 'DoorWidth', 'DoorHeight', 'DoorReference')
}
# Load-bearing columns zeroed in placeholder rows. DefaultRoom is NOT a clean template: real
# project files carry residual junk in it (projectA: four leftover wall lengths, floor U=1.18), so
# every category is always written -- empty categories get one explicit zero row, matching how
# RHVAC itself represents "no exposure".
$placeholderZeroColumns = @{
    Floor = @('FloorDescription', 'FloorConstructionMaterial', 'FloorOptions', 'FloorUValue', 'FloorLength',
        'FloorWidth', 'FloorPerimeter', 'FloorRadiant', 'FloorSealedCrawlSpace', 'FloorCrawlSpaceWallUValue')
    Roof = @('RoofDescription', 'RoofConstructionMaterial', 'RoofOptions', 'RoofUValue', 'RoofLength', 'RoofWidth')
    Wall = @('WallDescription', 'WallConstructionMaterial', 'WallGroupCode', 'WallUValue',
        'WallAboveGradeUValue', 'WallLength', 'WallHeight', 'WallDirection')
    Glass = @('GlassDescription', 'GlassConstructionMaterial', 'GlassUValue', 'GlassSHGC',
        'GlassWidth', 'GlassHeight', 'GlassReference', 'GlassOccurrences')
    Door = @('DoorDescription', 'DoorConstructionMaterial', 'DoorUValue', 'DoorWidth', 'DoorHeight', 'DoorReference')
}
# JSON catalog category key per blob category prefix.
$catalogCategoryKeys = @{ Floor = 'floors'; Roof = 'roofs'; Wall = 'walls'; Glass = 'glass'; Door = 'doors' }
$categories = 'Floor', 'Roof', 'Wall', 'Glass', 'Door'   # walls before the openings that reference them
# Material columns that follow the assembly; every other one describes the exposure it sits on.
$assemblyCodePattern = '(Description|ConstructionMaterial|Category|CLTDIndex|GroupCode|GlazingArrangement)$'

if ($isEdit) {
    $edits = Get-Content -LiteralPath $EditsJson -Raw | ConvertFrom-Json
    $updates = @(); if ($edits.PSObject.Properties['updates']) { $updates = @($edits.updates) }
    $deletes = @(); if ($edits.PSObject.Properties['deletes']) { $deletes = @($edits.deletes) }
    if ($updates.Count -eq 0 -and $deletes.Count -eq 0) { throw "No updates or deletes in $EditsJson" }
    $inputFile = $Source
    $rooms = @()
    $seedSystems = @()
    $deleteSeedRoom = $false
} elseif ($isSync) {
    $sync = Get-Content -LiteralPath $SyncJson -Raw | ConvertFrom-Json
    $seedSystems = @(); if ($sync.PSObject.Properties['systems']) { $seedSystems = @($sync.systems) }
    $rooms = @(); if ($sync.PSObject.Properties['inserts']) { $rooms = @($sync.inserts) }
    $updates = @(); if ($sync.PSObject.Properties['updates']) { $updates = @($sync.updates) }
    $deletes = @(); if ($sync.PSObject.Properties['deletes']) { $deletes = @($sync.deletes) }
    $deleteSeedRoom = [bool]($sync.PSObject.Properties['deleteUntouchedSeedRoom'] -and $sync.deleteUntouchedSeedRoom)
    if ($seedSystems.Count -eq 0 -and $rooms.Count -eq 0 -and $updates.Count -eq 0 -and
        $deletes.Count -eq 0 -and !$deleteSeedRoom) {
        throw "Nothing to sync in $SyncJson"
    }
    $inputFile = $Source
} else {
    $rooms = Get-Content -LiteralPath $RoomsJson -Raw | ConvertFrom-Json
    if ($null -eq $rooms) { throw "No rooms in $RoomsJson" }
    $rooms = @($rooms)
    $inputFile = $Template
    $updates = @()
    $deletes = @()
    $seedSystems = @()
    $deleteSeedRoom = $false
}

$inputPath = [IO.Path]::GetFullPath($inputFile)
$outputPath = [IO.Path]::GetFullPath($Output)
if ($inputPath -eq $outputPath) { throw 'Input and output must differ; the original is never written in place.' }
if (![IO.File]::Exists($inputPath)) { throw "Input file does not exist: $inputPath" }
Copy-Item -LiteralPath $inputPath -Destination $outputPath -Force

# --- Assembly preset catalog (SHIM; see assembly-presets.json header) --------------------------
$presetPath = Join-Path $PSScriptRoot 'assembly-presets.json'
$presets = @{}
if ([IO.File]::Exists($presetPath)) {
    $presetFile = Get-Content -LiteralPath $presetPath -Raw | ConvertFrom-Json
    foreach ($category in $catalogCategoryKeys.Keys) {
        $presets[$category] = @{}
        $key = $catalogCategoryKeys[$category]
        if (!$presetFile.PSObject.Properties[$key]) { continue }
        foreach ($entry in @($presetFile.$key)) {
            $cells = @{}
            foreach ($column in $entry.columns.PSObject.Properties) {
                $cells[$column.Name] = @{ VariantType = [uint16]$column.Value.variantType; Value = $column.Value.value }
            }
            $presets[$category][[string]$entry.name] = $cells
        }
    }
}

$connection = [System.Data.Odbc.OdbcConnection]::new(
    "Driver={Microsoft Access Driver (*.mdb)};Dbq=$outputPath;Uid=Admin;Pwd=;")

try {
    $connection.Open()

    # Seed index: category -> assembly description -> @{ Identifier; RowIndex }
    $seedIndex = @{}
    $seedRowCache = @{}
    $assemblyCellCache = @{}
    $command = $connection.CreateCommand()
    $command.CommandText = 'SELECT Identifier, Number, FloorDescription, RoofDescription, WallDescription, GlassDescription, DoorDescription FROM [Room] ORDER BY Identifier'
    $reader = $command.ExecuteReader()
    $existingNumbers = [Collections.Generic.HashSet[int]]::new()
    $numberByIdentifier = @{}
    while ($reader.Read()) {
        [void]$existingNumbers.Add($reader.GetInt32(1))
        $numberByIdentifier[$reader.GetInt32(0)] = $reader.GetInt32(1)
        foreach ($category in $categories) {
            if (!$seedIndex.ContainsKey($category)) { $seedIndex[$category] = @{} }
            $decoded = Read-Serialized $reader.GetValue($reader.GetOrdinal("${category}Description"))
            if ($null -eq $decoded) { continue }
            for ($rowIndex = 0; $rowIndex -lt $decoded.Values.Count; $rowIndex++) {
                $name = [string]$decoded.Values[$rowIndex]
                if ([string]::IsNullOrWhiteSpace($name)) { continue }
                if (!$seedIndex[$category].ContainsKey($name)) {
                    $seedIndex[$category][$name] = @{ Identifier = $reader.GetInt32(0); RowIndex = $rowIndex }
                }
            }
        }
    }
    $reader.Dispose()
    $command.Dispose()

    function Read-RoomRow([int]$identifier) {
        $rowCommand = $connection.CreateCommand()
        $rowCommand.CommandText = "SELECT * FROM [Room] WHERE Identifier = $identifier"
        $rowAdapter = [System.Data.Odbc.OdbcDataAdapter]::new($rowCommand)
        $rowTable = [System.Data.DataTable]::new()
        [void]$rowAdapter.Fill($rowTable)
        $rowAdapter.Dispose()
        $rowCommand.Dispose()
        return $rowTable.Rows[0]
    }

    function Get-SeedRow([int]$identifier) {
        $cacheKey = "$identifier"
        if (!$seedRowCache.ContainsKey($cacheKey)) { $seedRowCache[$cacheKey] = Read-RoomRow $identifier }
        return $seedRowCache[$cacheKey]
    }

    function Get-RowCells([string]$category, [System.Data.DataRow]$row, [int]$rowIndex) {
        $cells = @{}
        foreach ($column in $materialColumns[$category]) {
            $decoded = Read-Serialized $row[$column]
            if ($null -eq $decoded -or $decoded.Values.Count -eq 0) { throw "Room $($row['Identifier']) has no value for $column" }
            # Real files trim parallel arrays; a single value applies to all rows (README quirks).
            $cells[$column] = @{ VariantType = $decoded.VariantType; Value = $decoded.Values[[Math]::Min($rowIndex, $decoded.Values.Count - 1)] }
        }
        return $cells
    }

    function Get-AssemblyCells([string]$category, [string]$assemblyName) {
        # Material columns for one assembly: file row first, then the preset catalog, else $null
        # (the caller writes the whole category as a zero row and reports the fallback).
        $cacheKey = "$category|$assemblyName"
        if ($assemblyCellCache.ContainsKey($cacheKey)) { return $assemblyCellCache[$cacheKey] }
        $cells = $null
        if ($seedIndex[$category].ContainsKey($assemblyName)) {
            $seed = $seedIndex[$category][$assemblyName]
            $cells = Get-RowCells $category (Get-SeedRow $seed.Identifier) $seed.RowIndex
        } elseif ($presets.ContainsKey($category) -and $presets[$category].ContainsKey($assemblyName)) {
            $cells = $presets[$category][$assemblyName]
        }
        $assemblyCellCache[$cacheKey] = $cells
        return $cells
    }

    function Build-CategoryBlobs([string]$category, [object[]]$rows) {
        # One blob per column: material columns replicated from each row's resolved assembly, geometry
        # as given. Returns Missing when any assembly is unresolvable.
        $resolved = @()
        $missing = @()
        foreach ($row in $rows) {
            $name = $row["${category}Description"]
            $cells = Get-AssemblyCells $category $name
            if ($null -eq $cells) { $missing += $name } else { $resolved += ,$cells }
        }
        if ($missing.Count -gt 0) { return @{ Missing = @($missing | Sort-Object -Unique) } }
        $blobs = @{}
        foreach ($column in $materialColumns[$category]) {
            $perRow = @(foreach ($cells in $resolved) { $cells[$column].Value })
            $blobs[$column] = Write-Serialized $resolved[0][$column].VariantType $perRow
        }
        foreach ($column in $geometryColumns[$category]) {
            $perRow = @(foreach ($row in $rows) { $row[$column] })
            $blobs[$column] = Write-Serialized $(if ($perRow[0] -is [int]) { 0x2003 } else { 0x2004 }) $perRow
        }
        return @{ Blobs = $blobs }
    }

    $defaultColumns = @($connection.GetSchema('Columns') |
        Where-Object TABLE_NAME -eq 'DefaultRoom' |
        Sort-Object ORDINAL_POSITION |
        ForEach-Object COLUMN_NAME)
    $quotedDefaults = ($defaultColumns | ForEach-Object { "[$_]" }) -join ', '

    $defaultRoomCommand = $connection.CreateCommand()
    $defaultRoomCommand.CommandText = 'SELECT * FROM [DefaultRoom]'
    $defaultRoomAdapter = [System.Data.Odbc.OdbcDataAdapter]::new($defaultRoomCommand)
    $defaultRoomTable = [System.Data.DataTable]::new()
    [void]$defaultRoomAdapter.Fill($defaultRoomTable)
    $defaultRoom = $defaultRoomTable.Rows[0]
    $defaultRoomAdapter.Dispose()
    $defaultRoomCommand.Dispose()

    function Build-PlaceholderBlobs([string]$category) {
        # One zero row per column: load-bearing values zeroed, RHVAC's own defaults (categories,
        # screen types/coverages) kept from DefaultRoom so its dialogs stay sensible.
        $blobs = @{}
        foreach ($column in @($materialColumns[$category]) + @($geometryColumns[$category])) {
            if (-not $defaultRoomTable.Columns.Contains($column)) { continue }
            $decoded = Read-Serialized $defaultRoom[$column]
            if ($null -eq $decoded -or $decoded.Values.Count -eq 0) { continue }
            $value = $decoded.Values[0]
            if ($placeholderZeroColumns[$category] -contains $column) {
                if ($decoded.VariantType -eq 0x2008) { $value = '' } else { $value = 0 }
            }
            $blobs[$column] = Write-Serialized $decoded.VariantType @($value)
        }
        return $blobs
    }

    function Get-RoomRows([object]$room) {
        # The five categories of one RhvacRoom-shaped object: a hashtable per row, keyed by column.
        $rows = @{ Floor = @(); Roof = @(); Wall = @(); Glass = @(); Door = @() }
        foreach ($floor in @($room.Floors)) {
            $rows.Floor += @{
                FloorDescription = [string]$floor.Assembly.Name; FloorUValue = [single]$floor.Assembly.UValue
                FloorLength = [single]$floor.AreaSquareFeet; FloorWidth = [single]1; FloorPerimeter = [single]$floor.ExposedPerimeterFeet
            }
        }
        foreach ($roof in @($room.Roofs)) {
            $rows.Roof += @{
                RoofDescription = [string]$roof.Assembly.Name; RoofUValue = [single]$roof.Assembly.UValue
                RoofLength = [single]$roof.AreaSquareFeet; RoofWidth = [single]$roof.AreaMultiplier
            }
        }
        foreach ($wall in @($room.Walls)) {
            $rows.Wall += @{
                WallDescription = [string]$wall.Assembly.Name; WallUValue = [single]$wall.Assembly.UValue
                WallLength = [single]$wall.LengthFeet; WallHeight = [single]$wall.HeightFeet; WallDirection = [int]$wall.Direction
            }
            foreach ($window in @($wall.Windows)) {
                $rows.Glass += @{
                    GlassDescription = [string]$window.Assembly.Name; GlassUValue = [single]$window.Assembly.UValue
                    GlassSHGC = [single]$window.SolarHeatGainCoefficient; GlassWidth = [single]$window.WidthFeet
                    GlassHeight = [single]$window.HeightFeet; GlassReference = [int]$rows.Wall.Count; GlassOccurrences = [int]$window.Occurrences
                }
            }
            foreach ($door in @($wall.Doors)) {
                $rows.Door += @{
                    DoorDescription = [string]$door.Assembly.Name; DoorUValue = [single]$door.Assembly.UValue
                    DoorWidth = [single]$door.WidthFeet; DoorHeight = [single]$door.HeightFeet; DoorReference = [int]$rows.Wall.Count
                }
            }
        }
        return $rows
    }

    function Build-RoomBlobs([object]$room) {
        # A category whose assemblies cannot be resolved lands as one explicit zero row and is
        # reported in Fallbacks -- never guessed.
        $rows = Get-RoomRows $room
        $blobs = @{}
        $fallbacks = @()
        foreach ($category in $categories) {
            $built = if ($rows[$category].Count) { Build-CategoryBlobs $category $rows[$category] } else { @{} }
            if ($built.ContainsKey('Missing')) {
                $fallbacks += ,@{ category = $catalogCategoryKeys[$category]; assemblies = $built.Missing }
                $rows[$category] = @()
                # Without walls the ordinals glass/doors reference no longer exist.
                if ($category -eq 'Wall') { $rows.Glass = @(); $rows.Door = @() }
            }
            $blobs += $(if ($built.ContainsKey('Blobs')) { $built.Blobs } else { Build-PlaceholderBlobs $category })
        }
        return @{ Blobs = $blobs; Rows = $rows; Fallbacks = @($fallbacks) }
    }

    # --- Updates: patch what changed, refuse what would disturb a value nobody asked to change ---

    function Test-SameNumber([double]$left, [double]$right) { [Math]::Abs($left - $right) -le 1e-6 * [Math]::Abs($right) }

    function Get-FileRows([System.Data.DataRow]$row) {
        # Get-RoomRows as the file holds it, without zero-size padding rows. Index is the array
        # position, Ordinal the wall's place among real walls (0 = no such wall).
        $rows = @{}
        foreach ($category in $categories) {
            $cells = @{}
            foreach ($column in @("${category}Description") + $geometryColumns[$category]) {
                $decoded = Read-Serialized $row[$column]
                $cells[$column] = @(if ($decoded) { $decoded.Values })
            }
            $size = if ($category -in 'Glass', 'Door') { "${category}Width" } else { "${category}Length" }
            $rows[$category] = @(for ($index = 0; $index -lt $cells[$size].Count; $index++) {
                $held = @{ Index = $index }
                foreach ($column in $cells.Keys) {
                    $held[$column] = if ($index -lt $cells[$column].Count) { $cells[$column][$index] }
                        elseif ($column -like '*Description') { '' }
                        elseif ($column -in 'FloorWidth', 'RoofWidth', 'GlassOccurrences') { 1 } else { 0 }
                }
                if ($category -eq 'Floor') {
                    $held.DrawnWidth = $held.FloorWidth
                    $held.FloorLength = [double]$held.FloorLength * $held.FloorWidth
                    $held.FloorWidth = 1
                }
                if ($held[$size] -ne 0 -or $held.FloorPerimeter) { $held }
            })
            if ($category -in 'Glass', 'Door') {
                $wallNumbers = @($rows.Wall | ForEach-Object { $_.Index + 1 })
                foreach ($held in $rows[$category]) { $held.Ordinal = [array]::IndexOf($wallNumbers, [int]$held["${category}Reference"]) + 1 }
                $rows[$category] = @($rows[$category] | Sort-Object { $_.Ordinal }, { $_.Index })
            }
        }
        return $rows
    }

    function Compare-Cells([string]$category, [hashtable]$left, [hashtable]$right, [bool]$sameAssembly) {
        foreach ($column in $materialColumns[$category]) {
            if (!$sameAssembly -and $column -match $assemblyCodePattern) { continue }
            $a = $left[$column].Value
            $b = $right[$column].Value
            if ($(if ($a -is [string]) { $a -cne $b } else { [single]$a -ne [single]$b })) { $column }
        }
    }

    function Deny-Update([object]$room, [string]$category, [object[]]$columns, [string]$reason) {
        [Console]::Out.WriteLine("REFUSED: room $($room.Number) '$($room.Name)' $category [$(($columns | Sort-Object -Unique) -join ', ')]: $reason The file was not changed; make this edit in RHVAC.")
        exit 2
    }

    function Build-UpdateBlobs([object]$room, [System.Data.DataRow]$before) {
        $rows = Get-RoomRows $room
        $file = Get-FileRows $before
        $blobs = @{}
        $positions = @{}
        $wallsMoved = $false
        foreach ($category in $categories) {
            $nameColumn = "${category}Description"
            $referenceColumn = "${category}Reference"
            $isOpening = $category -in 'Glass', 'Door'
            $new = $rows[$category]
            $old = $file[$category]
            if (@($old | Where-Object { $_.Ordinal -eq 0 }).Count) { Deny-Update $room $category $referenceColumn 'an existing row points at a wall that has no length.' }
            foreach ($row in $new) {
                if ($isOpening) { $row[$referenceColumn] = [int]$positions.Wall[$row[$referenceColumn] - 1] + 1 }
                $size = if ($isOpening) { "${category}Width" } else { "${category}Length" }
                if (!$row[$size] -and !$row.FloorPerimeter) { Deny-Update $room $category $size 'a row has no size; leave it out to remove it.' }
            }
            $sameShape = (@($new | ForEach-Object { $_[$nameColumn] }) -join "`n") -ceq (@($old | ForEach-Object { $_[$nameColumn] }) -join "`n") -and $new.Count -eq $old.Count
            $disturbed = @()
            if ($sameShape) {
                $positions[$category] = @($old | ForEach-Object { $_.Index })
                $changes = @(for ($i = 0; $i -lt $new.Count; $i++) {
                    foreach ($column in $geometryColumns[$category]) {
                        $basis = if ($column -eq 'FloorWidth' -and $old[$i].DrawnWidth -ne 1) { 'FloorLength' } else { $column }
                        if (!(Test-SameNumber $new[$i][$basis] $old[$i][$basis])) { @{ Row = $i; Column = $column } }
                    }
                })
                if ($category -eq 'Wall') { $wallsMoved = @($changes | ForEach-Object { $_.Row } | Sort-Object -Unique).Count -gt 1 }
                if (!$changes.Count -and !($isOpening -and $wallsMoved)) { continue }
                # Rows of one assembly are told apart by position alone, so their other values must agree.
                for ($i = 1; $i -lt $old.Count; $i++) {
                    $twin = 0
                    while ($old[$twin][$nameColumn] -cne $old[$i][$nameColumn]) { $twin++ }
                    $disturbed += Compare-Cells $category (Get-RowCells $category $before $old[$twin].Index) (Get-RowCells $category $before $old[$i].Index) $true
                }
                if ($disturbed.Count) { Deny-Update $room $category $disturbed 'rows of the same assembly hold different values here, so the edit cannot tell which row keeps which.' }
                foreach ($group in @($changes | Group-Object { $_.Column })) {
                    $decoded = Read-Serialized $before[$group.Name]
                    $values = @(if ($decoded) { $decoded.Values })
                    if ($values.Count -le ($positions[$category] | Measure-Object -Maximum).Maximum) { Deny-Update $room $category $group.Name 'the file stores fewer values than rows.' }
                    foreach ($change in $group.Group) { $values[$positions[$category][$change.Row]] = $new[$change.Row][$change.Column] }
                    $blobs[$group.Name] = Write-Serialized $decoded.VariantType $values
                }
                continue
            }
            if ($category -eq 'Wall') { $wallsMoved = $true }
            $positions[$category] = @(for ($i = 0; $i -lt $new.Count; $i++) { $i })
            $built = if ($new.Count) { Build-CategoryBlobs $category $new } else { @{ Blobs = Build-PlaceholderBlobs $category } }
            if ($built.ContainsKey('Missing')) { Deny-Update $room $category $nameColumn "assembly '$($built.Missing -join "', '")' is not in the file or the preset catalog." }
            for ($i = 0; $i -lt $old.Count; $i++) {
                $own = Get-RowCells $category $before $old[$i].Index
                $seed = Get-AssemblyCells $category $old[$i][$nameColumn]
                $disturbed += if ($seed) { Compare-Cells $category $own $seed $true } else { $nameColumn }
                if ($category -eq 'Floor' -and $old[$i].DrawnWidth -ne 1) { $disturbed += 'FloorWidth' }
                if ($i -lt $new.Count -and $new[$i][$nameColumn] -cne $old[$i][$nameColumn]) {
                    $disturbed += Compare-Cells $category $own (Get-AssemblyCells $category $new[$i][$nameColumn]) $false
                }
            }
            if ($disturbed.Count) { Deny-Update $room $category $disturbed 'adding, removing, reordering or retyping rows would replace values set in RHVAC.' }
            $blobs += $built.Blobs
        }
        return @{ Blobs = $blobs; Rows = $rows; File = $file; Positions = $positions }
    }

    function Write-RoomBlobColumns([object]$transaction, [int]$identifier, [hashtable]$blobs, [string]$label) {
        if ($blobs.Count -eq 0) { return }
        $columns = @($blobs.Keys | Sort-Object)
        $update = $connection.CreateCommand()
        $update.Transaction = $transaction
        $update.CommandText = "UPDATE [Room] SET $((($columns | ForEach-Object { ""[$_] = ?"" }) -join ', ')) WHERE Identifier = ?"
        foreach ($column in $columns) {
            $bytes = [byte[]]$blobs[$column]
            [void]$update.Parameters.Add("@$column", [System.Data.Odbc.OdbcType]::Image, $bytes.Length)
            $update.Parameters[$update.Parameters.Count - 1].Value = $bytes
        }
        [void]$update.Parameters.Add('@identifier', [System.Data.Odbc.OdbcType]::Int)
        $update.Parameters[$update.Parameters.Count - 1].Value = $identifier
        if ($update.ExecuteNonQuery() -ne 1) { throw "Blob update failed for room $label" }
        $update.Dispose()
    }

    function Assert-RoomReadBack([int]$identifier, [object]$room, [hashtable]$built, [System.Data.DataRow]$before) {
        # Read-back verification: the row must hold the input exactly and, after an update, nothing else new.
        $verify = $connection.CreateCommand()
        $verify.CommandText = "SELECT Number, Description, Length, Height, VentilationCFM, WallLength, WallDirection, GlassReference, DoorReference FROM [Room] WHERE Identifier = $identifier"
        $verifyReader = $verify.ExecuteReader()
        if (!$verifyReader.Read()) { throw "Room $($room.Number) could not be read back" }
        $backNumber = $verifyReader.GetInt32(0)
        $backName = $verifyReader.GetString(1)
        $backVentilation = $verifyReader.GetDouble(4)
        $backWalls = Read-Serialized $verifyReader.GetValue(5)
        $backDirections = Read-Serialized $verifyReader.GetValue(6)
        $backGlassRefs = Read-Serialized $verifyReader.GetValue(7)
        $backDoorRefs = Read-Serialized $verifyReader.GetValue(8)
        $verifyReader.Dispose()
        $verify.Dispose()
        if ($backNumber -ne [int]$room.Number -or $backName -ne [string]$room.Name) {
            throw "Read-back mismatch for room $($room.Number): number/name"
        }
        if ($backVentilation -ne [double]$room.InternalLoads.VentilationCfm) {
            throw "Read-back mismatch for room $($room.Number): ventilation"
        }
        if ($before) {
            $after = Read-RoomRow $identifier
            $requested = @('Number', 'Description', 'SystemNumber', 'ZoneNumber', 'Height', 'PeopleNumber', 'LightingWatts',
                'EquipmentSensible', 'EquipmentLatent', 'VentilationCFM') + @($built.Blobs.Keys) + @(if ($built.AreaChanged) { 'Length', 'Width' })
            foreach ($column in $after.Table.Columns) {
                $name = $column.ColumnName
                if ($requested -notcontains $name -and "$($before[$name])" -cne "$($after[$name])") {
                    throw "Read-back mismatch for room $($room.Number): $name changed without being asked to"
                }
            }
            $file = Get-FileRows $after
            foreach ($category in $categories) {
                $rows = $built.Rows[$category]
                if ($file[$category].Count -ne $rows.Count) { throw "Read-back mismatch for room $($room.Number): $category row count" }
                for ($i = 0; $i -lt $rows.Count; $i++) {
                    $nameColumn = "${category}Description"
                    $position = $built.Positions[$category][$i]
                    $held = $file[$category] | Where-Object { $_.Index -eq $position }
                    $wrong = @($geometryColumns[$category] | Where-Object { !(Test-SameNumber $held[$_] $rows[$i][$_]) })
                    if ($held[$nameColumn] -cne $rows[$i][$nameColumn]) { $wrong += $nameColumn }
                    if (@($materialColumns[$category] | Where-Object { $built.Blobs.ContainsKey($_) }).Count -and $i -lt $built.File[$category].Count) {
                        $was = $built.File[$category][$i]
                        $wrong += Compare-Cells $category (Get-RowCells $category $before $was.Index) (Get-RowCells $category $after $position) ($was[$nameColumn] -ceq $rows[$i][$nameColumn])
                    }
                    if ($wrong.Count) { throw "Read-back mismatch for room $($room.Number): $category row $($i + 1) [$($wrong -join ', ')]" }
                }
            }
            return
        }
        if ($built.Rows.Wall.Count -gt 0) {
            $expectedDirections = (@($built.Rows.Wall | ForEach-Object { $_.WallDirection }) -join ',')
            if (($backDirections.Values -join ',') -ne $expectedDirections) {
                throw "Read-back mismatch for room $($room.Number): wall directions"
            }
        }
        else {
            # Empty category must land as one explicit zero row, never DefaultRoom residue.
            if (($backWalls.Values -join ',') -ne '0') {
                throw "Read-back mismatch for room $($room.Number): expected zero placeholder wall, got [$($backWalls.Values -join ',')]"
            }
        }
        if ($built.Rows.Glass.Count -gt 0 -and (($backGlassRefs.Values -join ',') -ne (@($built.Rows.Glass | ForEach-Object { $_.GlassReference }) -join ','))) {
            throw "Read-back mismatch for room $($room.Number): glass references"
        }
        if ($built.Rows.Door.Count -gt 0 -and (($backDoorRefs.Values -join ',') -ne (@($built.Rows.Door | ForEach-Object { $_.DoorReference }) -join ','))) {
            throw "Read-back mismatch for room $($room.Number): door references"
        }
    }

    # --- Per-room operations, shared by the insert / edit / sync lanes -------------------------

    $assemblyFallbacks = [Collections.Generic.List[object]]::new()

    function Add-AssemblyFallbacks([object]$room, [hashtable]$built) {
        foreach ($fallback in @($built.Fallbacks)) {
            [void]$assemblyFallbacks.Add([ordered]@{
                roomNumber = [int]$room.Number
                roomName = [string]$room.Name
                category = $fallback.category
                assemblies = @($fallback.assemblies)
            })
            "FALLBACK room $($room.Number) '$($room.Name)' $($fallback.category): assembly not in the file or the preset catalog [$($fallback.assemblies -join '; ')] -- category written as one zero row"
        }
    }

    # Add-Room writes its progress line to stdout like every other lane operation, so it publishes
    # the new autonumber PK here instead of returning it (a return would ride the same pipeline).
    $script:lastInsertedIdentifier = 0

    function Add-Room([object]$room) {
        if ($existingNumbers.Contains([int]$room.Number)) { throw "Room number $($room.Number) already exists in the target file." }
        [void]$existingNumbers.Add([int]$room.Number)

        $built = Build-RoomBlobs $room

        $transaction = $connection.BeginTransaction()

        $insert = $connection.CreateCommand()
        $insert.Transaction = $transaction
        $insert.CommandText = "INSERT INTO [Room] ([Number], [Description], $quotedDefaults) SELECT ?, ?, $quotedDefaults FROM [DefaultRoom]"
        [void]$insert.Parameters.Add('@number', [System.Data.Odbc.OdbcType]::Int)
        [void]$insert.Parameters.Add('@description', [System.Data.Odbc.OdbcType]::VarChar, 255)
        $insert.Parameters[0].Value = [int]$room.Number
        $insert.Parameters[1].Value = [string]$room.Name
        if ($insert.ExecuteNonQuery() -ne 1) { throw "Insert failed for room $($room.Number)" }
        $insert.Dispose()

        $identity = $connection.CreateCommand()
        $identity.Transaction = $transaction
        $identity.CommandText = 'SELECT MAX(Identifier) FROM [Room]'
        $identifier = [int]$identity.ExecuteScalar()
        $identity.Dispose()

        $loads = $room.InternalLoads
        $scalar = $connection.CreateCommand()
        $scalar.Transaction = $transaction
        $scalar.CommandText = @'
UPDATE [Room]
SET SystemNumber = ?, ZoneNumber = ?, Length = ?, Width = 1, Height = ?,
    PeopleNumber = ?, LightingWatts = ?, EquipmentSensible = ?, EquipmentLatent = ?, VentilationCFM = ?,
    Occurrences = 1, CalculationMode = 0
WHERE Identifier = ?
'@
        foreach ($value in @([int]$room.SystemNumber, [int]$room.ZoneNumber, [double]$room.AreaSquareFeet,
                [double]$room.CeilingHeightFeet, [int]$loads.People, [int][Math]::Round($loads.LightingWatts),
                [double]$loads.SensibleEquipmentBtuh, [double]$loads.LatentEquipmentBtuh,
                [double]$loads.VentilationCfm, $identifier)) {
            $parameter = $scalar.CreateParameter()
            $parameter.Value = $value
            [void]$scalar.Parameters.Add($parameter)
        }
        if ($scalar.ExecuteNonQuery() -ne 1) { throw "Scalar update failed for room $($room.Number)" }
        $scalar.Dispose()

        Write-RoomBlobColumns $transaction $identifier $built.Blobs "$($room.Number)"

        # Jet's bulk LONGBINARY update mangles adjacent LONGCHAR values; write them after the blobs.
        $name = $connection.CreateCommand()
        $name.Transaction = $transaction
        $name.CommandText = "UPDATE [Room] SET [Description] = ?, [RoomNotesPlainText] = 'Exported by Pe.Revit.Takeoff' WHERE [Identifier] = ?"
        [void]$name.Parameters.Add('@description', [System.Data.Odbc.OdbcType]::VarChar, 255)
        [void]$name.Parameters.Add('@identifier', [System.Data.Odbc.OdbcType]::Int)
        $name.Parameters[0].Value = [string]$room.Name
        $name.Parameters[1].Value = $identifier
        if ($name.ExecuteNonQuery() -ne 1) { throw "Name update failed for room $($room.Number)" }
        $name.Dispose()

        $transaction.Commit()
        $transaction.Dispose()

        Assert-RoomReadBack $identifier $room $built
        $numberByIdentifier[$identifier] = [int]$room.Number
        Add-AssemblyFallbacks $room $built
        $script:lastInsertedIdentifier = $identifier
        "Room $($room.Number) '$($room.Name)': identifier=$identifier walls=$($built.Rows.Wall.Count) glass=$($built.Rows.Glass.Count) doors=$($built.Rows.Door.Count) floors=$(@($room.Floors).Count) roofs=$(@($room.Roofs).Count) OK"
    }

    function Update-Room([object]$room) {
        $identifier = [int]$room.Identifier
        if (!$numberByIdentifier.ContainsKey($identifier)) { throw "No room with Identifier $identifier in $inputPath" }
        foreach ($pair in @($numberByIdentifier.GetEnumerator())) {
            if ($pair.Key -ne $identifier -and $pair.Value -eq [int]$room.Number) {
                throw "Room number $($room.Number) already belongs to Identifier $($pair.Key)."
            }
        }
        # Get-SeedRow caches the row, so later rooms still clone assemblies from its original state.
        $before = Get-SeedRow $identifier
        $built = Build-UpdateBlobs $room $before
        $built.AreaChanged = !(Test-SameNumber $room.AreaSquareFeet ([double]$before['Length'] * [double]$before['Width']))

        $transaction = $connection.BeginTransaction()

        $scalar = $connection.CreateCommand()
        $scalar.Transaction = $transaction
        # [Number] must be bracketed: it is a Jet reserved word in SET position.
        $scalar.CommandText = @"
UPDATE [Room]
SET [Number] = ?, [SystemNumber] = ?, [ZoneNumber] = ?, $(if ($built.AreaChanged) { '[Length] = ?, [Width] = 1, ' })[Height] = ?,
    [PeopleNumber] = ?, [LightingWatts] = ?, [EquipmentSensible] = ?, [EquipmentLatent] = ?, [VentilationCFM] = ?
WHERE [Identifier] = ?
"@
        $loads = $room.InternalLoads
        foreach ($value in @([int]$room.Number, [int]$room.SystemNumber, [int]$room.ZoneNumber) +
                @(if ($built.AreaChanged) { [double]$room.AreaSquareFeet }) + @([double]$room.CeilingHeightFeet, [int]$loads.People,
                [double]$loads.LightingWatts, [double]$loads.SensibleEquipmentBtuh,
                [double]$loads.LatentEquipmentBtuh, [double]$loads.VentilationCfm, $identifier)) {
            $parameter = $scalar.CreateParameter()
            $parameter.Value = $value
            [void]$scalar.Parameters.Add($parameter)
        }
        if ($scalar.ExecuteNonQuery() -ne 1) { throw "Scalar update failed for room Identifier $identifier" }
        $scalar.Dispose()

        Write-RoomBlobColumns $transaction $identifier $built.Blobs "Identifier $identifier"

        # Jet's bulk LONGBINARY update mangles adjacent LONGCHAR values, so rewrite the notes verbatim.
        $name = $connection.CreateCommand()
        $name.Transaction = $transaction
        $name.CommandText = 'UPDATE [Room] SET [Description] = ?, [RoomNotes] = ?, [RoomNotesPlainText] = ? WHERE [Identifier] = ?'
        [void]$name.Parameters.Add('@description', [System.Data.Odbc.OdbcType]::VarChar, 255)
        [void]$name.Parameters.Add('@notes', [System.Data.Odbc.OdbcType]::Text)
        [void]$name.Parameters.Add('@notesPlain', [System.Data.Odbc.OdbcType]::Text)
        [void]$name.Parameters.Add('@identifier', [System.Data.Odbc.OdbcType]::Int)
        $name.Parameters[0].Value = [string]$room.Name
        $name.Parameters[1].Value = $before['RoomNotes']
        $name.Parameters[2].Value = $before['RoomNotesPlainText']
        $name.Parameters[3].Value = $identifier
        if ($name.ExecuteNonQuery() -ne 1) { throw "Name update failed for room Identifier $identifier" }
        $name.Dispose()

        $transaction.Commit()
        $transaction.Dispose()

        Assert-RoomReadBack $identifier $room $built $before
        $numberByIdentifier[$identifier] = [int]$room.Number
        "Updated Identifier=$identifier number=$($room.Number) '$($room.Name)': walls=$($built.Rows.Wall.Count) glass=$($built.Rows.Glass.Count) doors=$($built.Rows.Door.Count) floors=$(@($room.Floors).Count) roofs=$(@($room.Roofs).Count)$(if ($built.AreaChanged) { "; Length and Width replaced: $($before['Length']) x $($before['Width']) -> $($room.AreaSquareFeet) x 1" }) OK"
    }

    function Remove-Room([int]$identifier) {
        if (!$numberByIdentifier.ContainsKey($identifier)) { throw "No room with Identifier $identifier in $inputPath" }

        # Duct sizing rows (TabularManualDDuctsize) reference rooms by Identifier -- a direct
        # RoomIdentifier plus a comma-list ReturnRunoutRoomIdentifiers. Deleting a referenced
        # room would silently corrupt the duct design, so refuse: the engineer detaches the
        # room in RHVAC's duct sizing first. (Nothing else references rooms; see README.)
        $referenceCommand = $connection.CreateCommand()
        $referenceCommand.CommandText = "SELECT COUNT(*) FROM [TabularManualDDuctsize] WHERE RoomIdentifier = $identifier OR (',' + ReturnRunoutRoomIdentifiers + ',') LIKE '%,$identifier,%'"
        $referenceCount = [int]$referenceCommand.ExecuteScalar()
        $referenceCommand.Dispose()
        if ($referenceCount -gt 0) {
            throw "Room Identifier $identifier is referenced by $referenceCount duct sizing row(s); detach it in RHVAC's duct sizing before deleting."
        }

        $delete = $connection.CreateCommand()
        $delete.CommandText = "DELETE FROM [Room] WHERE Identifier = $identifier"
        if ($delete.ExecuteNonQuery() -ne 1) { throw "Delete failed for room Identifier $identifier" }
        $delete.Dispose()
        [void]$existingNumbers.Remove($numberByIdentifier[$identifier])
        $numberByIdentifier.Remove($identifier)
        "Deleted Identifier=$identifier"
    }

    # --- Lanes --------------------------------------------------------------------------------

    if ($isEdit) {
        foreach ($room in $updates) { Update-Room $room }
        foreach ($identifierRaw in $deletes) { Remove-Room ([int]$identifierRaw) }
        "EDITED $($updates.Count) update(s), $($deletes.Count) delete(s) -> $outputPath"
    }
    elseif ($isSync) {
        # 1. First-run System seeding owns exactly Number + Description. Every other field remains
        #    NULL/default and is configured by the engineer in RHVAC.

        function Get-SystemMap {
            $map = @{}
            $systemCommand = $connection.CreateCommand()
            $systemCommand.CommandText = 'SELECT [Number], Identifier, Description FROM [System] ORDER BY [Number]'
            $systemReader = $systemCommand.ExecuteReader()
            while ($systemReader.Read()) {
                $map[$systemReader.GetInt32(0)] = @{
                    Identifier = $systemReader.GetInt32(1)
                    Name = $(if ($systemReader.IsDBNull(2)) { '' } else { $systemReader.GetString(2) })
                }
            }
            $systemReader.Dispose()
            $systemCommand.Dispose()
            return $map
        }

        $systemMap = Get-SystemMap
        $seededSystems = [Collections.Generic.List[object]]::new()
        foreach ($system in $seedSystems) {
            $number = [int]$system.Number
            $systemName = [string]$system.Name
            if ($systemMap.ContainsKey($number)) {
                # Idempotent: an existing system is left exactly as the engineer has it, never renamed.
                [void]$seededSystems.Add([ordered]@{
                    number = $number; name = $systemMap[$number].Name
                    identifier = $systemMap[$number].Identifier; seeded = $false
                })
                "System $number already exists ('$($systemMap[$number].Name)'); left untouched"
                continue
            }
            $systemInsert = $connection.CreateCommand()
            $systemInsert.CommandText = 'INSERT INTO [System] ([Number], [Description]) VALUES (?, ?)'
            [void]$systemInsert.Parameters.Add('@number', [System.Data.Odbc.OdbcType]::Int)
            [void]$systemInsert.Parameters.Add('@description', [System.Data.Odbc.OdbcType]::VarChar, 255)
            $systemInsert.Parameters[0].Value = $number
            $systemInsert.Parameters[1].Value = $systemName
            if ($systemInsert.ExecuteNonQuery() -ne 1) { throw "System insert failed for Number $number" }
            $systemInsert.Dispose()
            $systemMap = Get-SystemMap
            if (!$systemMap.ContainsKey($number)) { throw "System $number could not be read back after insert" }
            if ($systemMap[$number].Name -ne $systemName) {
                throw "System $number read back as '$($systemMap[$number].Name)', expected '$systemName'"
            }
            [void]$seededSystems.Add([ordered]@{
                number = $number; name = $systemName
                identifier = $systemMap[$number].Identifier; seeded = $true
            })
            "Seeded System $number '$systemName' (identifier=$($systemMap[$number].Identifier))"
        }

        # Jet does not enforce Room.SystemNumber -> System.Number. Refuse orphans before writing.
        foreach ($room in @($rooms) + @($updates)) {
            if (!$systemMap.ContainsKey([int]$room.SystemNumber)) {
                throw "Room $($room.Number) references System $($room.SystemNumber), which does not exist in the target file (systems: $(($systemMap.Keys | Sort-Object) -join ', ')). Seed it or fix the room."
            }
        }

        # 2. Inserts, 3. updates, 4. explicit deletes.
        $insertedRooms = [Collections.Generic.List[object]]::new()
        foreach ($room in $rooms) {
            Add-Room $room
            [void]$insertedRooms.Add([ordered]@{
                number = [int]$room.Number; name = [string]$room.Name
                identifier = $script:lastInsertedIdentifier
            })
        }
        foreach ($room in $updates) { Update-Room $room }
        foreach ($identifierRaw in $deletes) { Remove-Room ([int]$identifierRaw) }

        # 5. The template's blank seed room, LAST: the insert lane clones assembly code fields out
        #    of rows already in the file, and in the firm template this room is the only such row.
        $seedRoomIdentifier = 1
        $seedRoomReport = [ordered]@{ identifier = $seedRoomIdentifier; action = 'not-requested'; reason = '' }
        if ($deleteSeedRoom) {
            if (!$numberByIdentifier.ContainsKey($seedRoomIdentifier)) {
                $seedRoomReport.action = 'kept'
                $seedRoomReport.reason = "no room with Identifier $seedRoomIdentifier exists"
            } else {
                $seedCommand = $connection.CreateCommand()
                $seedCommand.CommandText = "SELECT * FROM [Room] WHERE Identifier = $seedRoomIdentifier"
                $seedAdapter = [System.Data.Odbc.OdbcDataAdapter]::new($seedCommand)
                $seedTable = [System.Data.DataTable]::new()
                [void]$seedAdapter.Fill($seedTable)
                $seedAdapter.Dispose()
                $seedCommand.Dispose()
                $seedRow = $seedTable.Rows[0]

                # "Untouched" means byte/scalar equality with DefaultRoom across every shared column,
                # plus a blank Description. This deliberately keeps the row on any ambiguity.
                $reasons = @()
                if (-not [string]::IsNullOrWhiteSpace([string]$seedRow['Description'])) { $reasons += "name is '$($seedRow['Description'])'" }
                $defaultAdapter = [System.Data.Odbc.OdbcDataAdapter]::new('SELECT * FROM [DefaultRoom]', $connection)
                $defaultTable = [System.Data.DataTable]::new()
                [void]$defaultAdapter.Fill($defaultTable)
                $defaultAdapter.Dispose()
                if ($defaultTable.Rows.Count -ne 1) {
                    $reasons += "DefaultRoom has $($defaultTable.Rows.Count) rows"
                } else {
                    $defaultRow = $defaultTable.Rows[0]
                    foreach ($column in $defaultTable.Columns) {
                        $name = $column.ColumnName
                        $left = $seedRow[$name]
                        $right = $defaultRow[$name]
                        $equal = if ($left -is [DBNull] -and $right -is [DBNull]) { $true }
                            elseif ($left -is [byte[]] -and $right -is [byte[]]) {
                                [BitConverter]::ToString($left) -eq [BitConverter]::ToString($right)
                            } else { $left -eq $right }
                        if (!$equal) { $reasons += "$name differs from DefaultRoom" }
                    }
                }
                if ($reasons.Count -gt 0) {
                    $seedRoomReport.action = 'kept'
                    $seedRoomReport.reason = "room has been edited: $($reasons -join '; ')"
                    "SEED ROOM KEPT (Identifier $seedRoomIdentifier): $($seedRoomReport.reason)"
                } else {
                    Remove-Room $seedRoomIdentifier | Out-Null
                    $seedRoomReport.action = 'deleted'
                    $seedRoomReport.reason = 'blank template row exactly matches DefaultRoom'
                    "SEED ROOM DELETED (Identifier $seedRoomIdentifier)"
                }
            }
        }

        # 6. fileIdentity. The .r10 schema carries NO GUID or stable id of any kind (probed: the
        #    Project table is 9 free-text/flag columns, Client 9, Version 6 build numbers). The
        #    strongest available identity is therefore the file name plus a stamp over the
        #    engineer-facing project/client titles: it survives a copy or a rename of the file, and
        #    it CHANGES when the engineer retitles the project. Both halves are reported so the
        #    caller can detect drift instead of silently trusting a match.
        $projectCommand = $connection.CreateCommand()
        $projectCommand.CommandText = 'SELECT ProjectTitle FROM [Project]'
        $projectTitle = [string]$projectCommand.ExecuteScalar()
        $projectCommand.Dispose()
        $clientCommand = $connection.CreateCommand()
        $clientCommand.CommandText = 'SELECT ClientName FROM [Client]'
        $clientName = [string]$clientCommand.ExecuteScalar()
        $clientCommand.Dispose()
        $stampSource = $projectTitle + [char]0 + $clientName
        $stampBytes = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($stampSource))
        $fileIdentity = [ordered]@{
            fileName = [IO.Path]::GetFileName($inputPath)
            projectTitle = $projectTitle
            clientName = $clientName
            stamp = ([BitConverter]::ToString($stampBytes) -replace '-').Substring(0, 16).ToLowerInvariant()
        }

        $result = [ordered]@{
            outputPath = $outputPath
            fileIdentity = $fileIdentity
            systems = @($seededSystems)
            insertedRooms = @($insertedRooms)
            updated = $updates.Count
            deleted = @($deletes | ForEach-Object { [int]$_ })
            seedRoom = $seedRoomReport
            assemblyFallbacks = @($assemblyFallbacks)
            roomCount = $numberByIdentifier.Count
        }
        if ($ResultJson) {
            $result | ConvertTo-Json -Depth 8 | Out-File -LiteralPath $ResultJson -Encoding utf8
        }
        "SYNCED systems=$($seededSystems.Count) inserted=$($insertedRooms.Count) updated=$($updates.Count) deleted=$(@($deletes).Count) seedRoom=$($seedRoomReport.action) fallbacks=$($assemblyFallbacks.Count) -> $outputPath"
    }
    else {
        foreach ($room in $rooms) { Add-Room $room }
        "EXPORTED $($rooms.Count) room(s) -> $outputPath"
    }
} finally {
    $connection.Dispose()
}
