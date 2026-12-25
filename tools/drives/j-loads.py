"""Journey J-loads (<=10 min, cloud-box self-contained):
1. With firm `manualJTables` unset, verify Loads refuses `loads.calculated` with a plain refusal message
   and shows only imported loads (no fabricated calculation).
2. Write a tiny synthetic `tablesSchema`-compliant JSON file in the run's temp firm folder (zero real ACCA
   tables in git) plus a synthetic imported load report (zero `.r10`/Jet needed), verify `loads.calculated`
   (`origin: "calculated"`, `"not ACCA approved"`) and `loads.systems` (`origin: "imported"`) stay strictly
   separated in both API and UI, and save `ev/j-loads-compare.png`.

    python tools/drives/j-loads.py --model snowdon-26
    python tools/drives/j-loads.py snowdon-26

Cloud-box dispatch:
  Run on the cloud box with `windows-desk:screen` + `windows-desk:revit` (do NOT pass `--when-idle` on a
  locked cloud box; `--when-idle` is optional and default off, for `kp-pc` only).

Split-off `kp-pc` piece:
  Real `.private/` firm ACCA Manual J tables + live Pea comparing system 1: run
  `python tools/drives/house-journey.py <model alias> <report-1.r10> <report-2.r10> --tables <private-tables.json>`
  and ask Pea to compare system 1 on `kp-pc`.

Falsification criteria (what proves the feature WRONG):
  - Calling `loads.calculated` with `manualJTables` unset succeeds or omits `"Manual J tables are not installed for this firm."`.
  - `rooms.loads` before tables are configured returns a non-null `calculated` side or fails to mark the imported side `"Imported (RHVAC)"`.
  - Calling `loads.calculated` with synthetic tables fails, omits `origin: "calculated"` or `"not ACCA approved"`, or yields empty/zero systems.
  - `rooms.loads` after configuring tables leaks numbers between `imported` and `calculated` or fails to mark them apart.
  - The Rooms UI fails to render both `Imported (RHVAC)` and `Calculated (Manual J — not ACCA approved)` sections with distinct
    chip styling (`solid` vs `dashed` border and distinct colors) and their exact distinct Btu/h totals.

Judgeable screenshot: ev/j-loads-compare.png.
"""
import argparse, json, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

IMPORTED = "Imported (RHVAC)"
CALCULATED = "Calculated (Manual J — not ACCA approved)"

SYNTHETIC_TABLES_AND_HOUSE = """import { writeFileSync } from "node:fs";
import { tables } from "./products/loads/domain/src/made-up-tables.fixture.ts";
import { house } from "./products/loads/domain/src/two-room-house.fixture.ts";
for (const [name, value] of Object.entries({ tables, house: { ...house, ventilation: [] } }))
  writeFileSync(`${process.argv.at(-1)}/${name}.json`, JSON.stringify(value));
"""

SEED_REPORT = """import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createJiti } from "jiti";

const spec = JSON.parse(readFileSync(process.argv.at(-1), "utf8"));
const jiti = createJiti(process.cwd() + "/package.json");
const { Effect, Layer } = await jiti.import("effect");
const { HeavyReadCache, RhvacRunner } = await jiti.import("@pe/host-core");
const { heavyReadCacheLayer } = await jiti.import("@pe/host-core/cache");
const { readRhvacCopy } = await jiti.import("@pe/host-internal/rhvac-file");
const { desktopCacheDbPath, resolveDesktopHostConfig } = await jiti.import("./src/desktop-config.ts");
const { desktopCacheDbLayer } = await jiti.import("./src/local/cache-db.ts");

const cfg = resolveDesktopHostConfig(process.argv);
const dbPath = desktopCacheDbPath(cfg);
mkdirSync(dirname(dbPath), { recursive: true });
const payload = JSON.stringify(spec.tables);
const sha256 = createHash("sha256").update(payload).digest("hex");
mkdirSync(dirname(spec.filePath), { recursive: true });
writeFileSync(spec.filePath, payload, "utf8");
const inspected = { schemaVersion: 1, source: { sha256 }, tables: spec.tables };
const runner = Layer.succeed(RhvacRunner, RhvacRunner.of({ run: () => Effect.succeed(inspected) }));
const layer = heavyReadCacheLayer.pipe(Layer.provide(desktopCacheDbLayer(dbPath)), Layer.merge(runner));
await Effect.runPromise(
  Effect.gen(function* () {
    const cache = yield* HeavyReadCache;
    yield* readRhvacCopy(sha256, basename(spec.filePath), Effect.succeed(spec.filePath), cache);
  }).pipe(Effect.provide(layer)),
);
process.stdout.write(JSON.stringify({ fileName: basename(spec.filePath), path: spec.filePath, sha256 }));
"""

SYNTHETIC_IMPORTED_TABLES = {
    "Room": {
        "rows": [
            {
                "Identifier": 1,
                "Number": 1,
                "Description": "Living Room",
                "SystemNumber": 1,
                "CFMSupplyActual": 240,
                "CFMSupplyCooling": 240,
                "CFMSupplyHeating": 200,
                "RegistersCalculated": 2,
            },
            {
                "Identifier": 2,
                "Number": 2,
                "Description": "Kitchen",
                "SystemNumber": 1,
                "CFMSupplyActual": 160,
                "CFMSupplyCooling": 160,
                "CFMSupplyHeating": 140,
                "RegistersCalculated": 1,
            },
        ]
    },
    "System": {
        "rows": [
            {
                "Identifier": 1,
                "Number": 1,
                "Description": "System 1",
                "CalculatedHeatingLoad": 24500,
                "CalculatedCoolingSensibleLoadAverage": 14200,
                "CalculatedCoolingLatentLoadAverage": 2800,
                "CalculatedPeakMethodForSystem": False,
                "CalculatedPeakMethodForRooms": False,
            }
        ]
    },
    "OutdoorDesign": {
        "rows": [
            {
                "SummerIndoorDryBulb": 75,
                "SummerOutdoorDryBulb": 95,
                "WinterIndoorDryBulb": 70,
                "WinterOutdoorDryBulb": 20,
            }
        ]
    },
    "Results": {
        "rows": [
            {
                "BuildingHeatingLoad": 24500,
                "BuildingCoolingLoadNet": 17000,
                "BuildingArea": 1400,
                "PeopleInBuilding": 4,
            }
        ]
    },
    "Project": {"rows": []},
    "Client": {"rows": []},
}

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("alias", nargs="?", help="Model alias (default: snowdon-26)")
parser.add_argument("--model", dest="model", default="snowdon-26", help="Model alias (default: snowdon-26)")
parser.add_argument("--keep", action="store_true", help="Leave Revit open after a pass")
parser.add_argument("--session", help="Share an open Revit session by name")
parser.add_argument("--when-idle", type=float, default=None, help="Optional (kp-pc only; default off): wait for N idle minutes")
options = parser.parse_args()
alias = options.alias or options.model

with Drive("j-loads") as d:
    d.setup("--web", "--model", f"{alias}=A.rvt")
    shared, project = d.root / "shared", f"Projects/{d.tag}loads"
    settings = shared / "Software/Pe.Tools/Settings"
    for folder in (settings, shared / project):
        folder.mkdir(parents=True, exist_ok=True)
    (settings / "loads.json").unlink(missing_ok=True)

    synthetic = d.evidence / "synthetic"
    synthetic.mkdir(exist_ok=True)
    d.command("write synthetic house and Manual J tables", "node", "--input-type=module", "-e",
              SYNTHETIC_TABLES_AND_HOUSE, synthetic, cwd="ts")
    home, tables = synthetic / "house.json", synthetic / "tables.json"
    report_spec = synthetic / "imported-report-spec.json"
    report_path = synthetic / "synthetic-imported.r10"
    report_spec.write_text(json.dumps({"filePath": str(report_path), "tables": SYNTHETIC_IMPORTED_TABLES}), encoding="utf-8")
    seeded = json.loads(d.command("seed synthetic imported report into HeavyReadCache", "node", "--input-type=module", "-e",
                                  SEED_REPORT, report_spec, cwd="ts/apps/host", env={"PE_LANE": "dev"}))

    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, env=firm, limit=1200)
    doc = d.document()
    target = doc["key"]
    d.act("choose the project folder", "project.home.set", {"path": project}, doc)

    def choose(cell, label, path, source, saw):
        chosen = {field: source[field] for field in ("fileName", "sha256")}
        d.act(f"choose {Path(path).name}", "decisions.record", {
            "decision": {
                "kind": "value",
                "key": {"product": "loads", "cell": cell, "subject": 'name:["project"]'},
                "label": label,
                "value": chosen,
                "why": "",
                "citations": [{"path": str(path), "sha256": chosen["sha256"], "label": chosen["fileName"]}],
            },
            "saw": saw,
        }, doc)

    choose("report", "Load report", report_path, seeded, [])

    calculate = lambda name, status: d.http(name, "POST", "/call", {"key": "loads.calculated", "request": {"path": str(home)}}, status=status, limit=600)
    refusal = json.dumps(calculate("calculate without manualJTables is refused", 422))
    d.check("refusal explains firm has no Manual J tables", "Manual J tables are not installed for this firm." in refusal, refusal)
    before = d.value("loads before tables", "rooms.loads", doc)
    d.check("only imported loads are shown before tables",
            before["calculated"] is None
            and before["imported"] is not None
            and before["imported"]["mark"] == IMPORTED
            and before["imported"]["error"] is None
            and len(before["imported"]["systems"]) == 1,
            before)

    (settings / "loads.json").write_text(json.dumps({"manualJTables": str(tables.resolve())}), encoding="utf-8")
    calculated = calculate("calculate with synthetic tables", 200)
    d.check("loads.calculated marks origin calculated and not ACCA approved",
            calculated.get("origin") == "calculated"
            and calculated.get("mark") == CALCULATED
            and "not acca approved" in (calculated.get("notice") or "").lower()
            and len(calculated.get("systems") or []) >= 1,
            calculated)

    choose("house", "Manual J house", home, calculated["source"], [])
    beside = d.value("loads beside", "rooms.loads", doc)
    imported_heat = beside["imported"]["systems"][0]["values"]["CalculatedHeatingLoad"]["value"]
    calc_heat = beside["calculated"]["systems"][0]["values"]["CalculatedHeatingLoad"]["value"]
    d.check("both imported and calculated loads are marked apart",
            (beside["imported"]["mark"], beside["calculated"]["mark"]) == (IMPORTED, CALCULATED)
            and beside["calculated"]["error"] is None,
            beside)
    d.check("neither side holds the other's numbers",
            beside["imported"] == before["imported"]
            and [row["values"] for row in beside["calculated"]["systems"]] == [row["values"] for row in calculated["systems"]]
            and imported_heat != calc_heat,
            {"importedHeat": imported_heat, "calculatedHeat": calc_heat})

    def fmt_btuh(val):
        rounded = round(val, 1)
        return f"{int(rounded):,}" if rounded == int(rounded) else f"{rounded:,.1f}"

    levels = d.value("plans", "rooms.plans", doc)["levels"]
    view = next(row["view"] for level in levels for row in level["views"] if row["type"] == "FloorPlan")
    d.keep("j-loads", {
        "view": view,
        "marks": [IMPORTED, CALCULATED],
        "importedFile": seeded["fileName"],
        "calculatedFile": calculated["source"]["fileName"],
        "importedHeat": fmt_btuh(imported_heat),
        "calculatedHeat": fmt_btuh(calc_heat),
    }, numbered=False)
    d.command("verify loads comparison UI", "node", "--import", "jiti/register", "tests/e2e/j-loads.ts",
              d.origin, target, d.evidence, limit=900, cwd="ts")
