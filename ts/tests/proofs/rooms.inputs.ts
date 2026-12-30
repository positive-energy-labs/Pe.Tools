import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { tables } from "../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house } from "../../products/loads/domain/src/two-room-house.fixture.ts";

type Row = Readonly<Record<string, string | number>>;
type Report = Readonly<Record<"Project" | "System" | "Room" | "Results", readonly Row[]>>;

const room = (
  id: number,
  name: string,
  [cooling, heating, actual]: readonly [number, number, number],
  [registers, people]: readonly [number, number] = [1, 0],
): Row => ({
  Identifier: id,
  Number: 100 + id,
  Description: name,
  SystemNumber: id % 2 ? 1 : 2,
  CFMSupplyCooling: cooling,
  CFMSupplyHeating: heating,
  CFMSupplyActual: actual,
  RegistersCalculated: registers,
  VentilationCFM: 10,
  PeopleNumber: people,
  LightingWatts: 100,
  EquipmentSensible: 200,
  EquipmentLatent: 50,
});
const system = (id: number, [heating, sensible, latent]: readonly [number, number, number]) => ({
  Identifier: 30 + id,
  Number: id,
  Description: `AHU-${id}`,
  CalculatedHeatingLoad: heating,
  CalculatedCoolingSensibleLoadAverage: sensible,
  CalculatedCoolingLatentLoadAverage: latent,
});
const building = (heating: number, cooling: number) => ({
  BuildingHeatingLoad: heating,
  BuildingCoolingLoadNet: cooling,
});
const unchanged = [
  room(4, "Conference", [180, 170, 180]),
  room(9, "Library", [90, 80, 90]),
  room(10, "Laundry", [60, 50, 60]),
  room(11, "Mudroom", [45, 55, 45]),
  room(12, "Nursery", [75, 70, 75]),
  room(13, "Workshop", [140, 160, 140]),
  room(14, "Gallery", [110, 95, 110]),
];

const first: Report = {
  Project: [{ ProjectTitle: "Made-up house, first issue" }],
  System: [system(1, [24_100, 18_200, 2_800]), system(2, [13_300, 9_400, 1_500])],
  Results: [building(37_400, 31_900)],
  Room: [
    room(1, "Kitchen", [120, 150, 120]),
    room(2, "Hall", [100, 90, 100]),
    room(3, "Office", [200, 180, 200]),
    ...unchanged,
    room(5, "Bath", [40, 30, 40]),
    room(6, "Bedroom", [130, 115, 130]),
    room(7, "Playroom", [160, 150, 160]),
    room(8, "Pantry", [20, 15, 20]),
  ],
};
const revised: Report = {
  Project: [{ ProjectTitle: "Made-up house, revised" }],
  System: [system(1, [26_600, 20_700, 3_100]), system(2, [13_800, 9_900, 1_700])],
  Results: [building(40_400, 35_400)],
  Room: [
    room(1, "Kitchen", [155, 165, 155], [2, 1]),
    room(2, "Hall", [130, 110, 130]),
    room(3, "Office", [240, 210, 240], [2, 0]),
    ...unchanged,
    room(5, "Bath", [40, 45, 40]),
    room(6, "Bedroom", [150, 125, 150]),
    room(7, "Playroom", [160, 150, 160], [2, 4]),
    room(16, "Sunroom", [125, 105, 125]),
  ],
};

const JET = String.raw`param([string]$Spec, [string]$Out)
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Jet needs the 32-bit Windows PowerShell in SysWOW64.' }
$source = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$Out"
$catalog = New-Object -ComObject ADOX.Catalog
$null = $catalog.Create($source)
$catalog.ActiveConnection.Close()
$conn = [Data.OleDb.OleDbConnection]::new($source)
$conn.Open()
function Run([string]$sql) {
  $command = $conn.CreateCommand()
  $command.CommandText = $sql
  $null = $command.ExecuteNonQuery()
  $command.Dispose()
}
try {
  foreach ($table in (Get-Content -LiteralPath $Spec -Raw | ConvertFrom-Json).PSObject.Properties) {
    $columns = $table.Value[0].PSObject.Properties | ForEach-Object {
      $type = if ($_.Value -is [string]) { 'TEXT(80)' } elseif ($_.Name -match 'Identifier|Number$' -and $_.Name -ne 'PeopleNumber') { 'INT' } else { 'DOUBLE' }
      "[$($_.Name)] $type"
    }
    Run "CREATE TABLE [$($table.Name)] ($($columns -join ', '))"
    foreach ($row in $table.Value) {
      $values = $row.PSObject.Properties | ForEach-Object {
        if ($_.Value -is [string]) { "'" + $_.Value.Replace("'", "''") + "'" } else { $_.Value }
      }
      Run "INSERT INTO [$($table.Name)] VALUES ($($values -join ', '))"
    }
  }
} finally { $conn.Dispose() }
`;

function jetReport(folder: string, name: string, report: Report) {
  const [script, spec, out] = [`make.ps1`, `${name}.json`, `${name}.r10`].map((file) =>
    join(folder, file),
  ) as [string, string, string];
  writeFileSync(script, JET);
  writeFileSync(spec, JSON.stringify(report));
  const shell = join(
    process.env.WINDIR ?? "C:\\Windows",
    "SysWOW64/WindowsPowerShell/v1.0/powershell.exe",
  );
  execFileSync(
    shell,
    [
      ...["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      ...["-Spec", spec, "-Out", out],
    ],
    { timeout: 120_000, windowsHide: true },
  );
  return out;
}

function given(folder: string, reports: string) {
  const paths = reports.split(";").map((path) => path.trim());
  if (paths.length !== 2 || paths.some((path) => !path))
    throw Error(`PE_PROOF_REPORTS holds two files, "first;revised". It is: ${reports}`);
  return paths.map((path, index) => {
    const copy = join(folder, `v${index + 1}${extname(path)}`);
    copyFileSync(path, copy);
    return copy;
  }) as [string, string];
}

export const madeUp = { first, revised };

export function loadFiles() {
  const folder = mkdtempSync(join(tmpdir(), "pe-proof-reports-"));
  const json = (name: string, value: object) => {
    const path = join(folder, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const reports = process.env.PE_PROOF_REPORTS;
  const [v1, v2] = reports
    ? given(folder, reports)
    : [jetReport(folder, "v1", first), jetReport(folder, "v2", revised)];
  return {
    folder,
    v1,
    v2,
    house: json("house.json", { ...house, ventilation: [] }),
    tables: json("tables.json", tables),
  };
}
