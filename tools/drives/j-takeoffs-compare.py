"""Journey J-takeoffs-compare (<=10 min, cloud-box self-contained):
1. Draws two designer filled regions in a copy of the model, opens Takeoffs, verifies room shape
   SVG thumbnails render non-empty inside `@pe/ui/list`, adopts one region by `UniqueId` with a
   typed name and system tag, and confirms Revit itself holds the adopted name/tag while leaving
   the other region untouched.
2. Draws two Pe rooms in the copy, imports synthetic load report v1 then revised report v2 (zero
   `.r10`/Jet needed), opens the House pane, verifies the report-revision diff renders the exact
   changed room and added room without moving accepted airflow, and saves `ev/j-takeoffs-compare.png`.

    python tools/drives/j-takeoffs-compare.py --model snowdon-26
    python tools/drives/j-takeoffs-compare.py snowdon-26

Cloud-box dispatch:
  Run on the cloud box with `windows-desk:screen` + `windows-desk:revit` (do NOT pass `--when-idle` on a
  locked cloud box; `--when-idle` is optional and default off, for `kp-pc` only).

Split-off `kp-pc` piece:
  Real `.r10` load reports + `.private/` firm ACCA tables: run
  `python tools/drives/house-journey.py <model alias> <report-1.r10> <report-2.r10> --tables <private-tables.json>`
  on `kp-pc`.

Falsification criteria (what proves the feature WRONG):
  - Takeoffs renders fewer than 2 non-empty `svg[data-room-shape]` thumbnails inside `@pe/ui/list`
    (path width/height <= 4 px or overflowing its SVG box).
  - The adopt preview omits the region's `UniqueId`, or Revit's own `takeoffs.candidates` readback
    does not preserve both `UniqueId`s, fails to store the typed name/tag on the chosen region,
    or mutates the unchosen region.
  - Importing synthetic report v2 silently moves accepted airflow, fails to flag the changed room
    (`Living Room`), falsely flags the unchanged room (`Kitchen`), or omits the changed/added rooms
    from `rooms.report-changes` or the House pane's `Report changes` diff table.

Judgeable screenshots: ev/j-takeoffs-adopted.png and ev/j-takeoffs-compare.png.
"""
import argparse, json, sys, uuid; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

from drive import Drive

REGIONS = """using Autodesk.Revit.DB;
var view = (ViewPlan)doc.GetElement(Arg<string>("view"));
var type = new FilteredElementCollector(doc).OfClass(typeof(FilledRegionType)).FirstElementId();
double x = Arg<double>("x"), y = Arg<double>("y");
CurveLoop Loop(params (double X, double Y)[] at) => CurveLoop.Create(at.Select((p, i) => (Curve)Line.CreateBound(
    new XYZ(x + p.X, y + p.Y, 0), new XYZ(x + at[(i + 1) % at.Length].X, y + at[(i + 1) % at.Length].Y, 0))).ToList());
var made = new List<string>();
Transact("Draw two designer regions", () => {
    made.Add(FilledRegion.Create(doc, type, view.Id, new List<CurveLoop> { Loop((0, 0), (24, 0), (24, 8), (10, 8), (10, 16), (0, 16)) }).UniqueId);
    made.Add(FilledRegion.Create(doc, type, view.Id, new List<CurveLoop> { Loop((30, 0), (40, 0), (40, 16), (30, 16)) }).UniqueId);
});
var seen = new FilteredElementCollector(doc, view.Id).OfClass(typeof(FilledRegion)).Select(e => e.UniqueId).ToHashSet();
Result(new { made, visible = made.All(seen.Contains) });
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

BASE_SYSTEM = {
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

REPORT_V1 = {
    **BASE_SYSTEM,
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
}

REPORT_V2 = {
    **BASE_SYSTEM,
    "Room": {
        "rows": [
            {
                "Identifier": 1,
                "Number": 1,
                "Description": "Living Room",
                "SystemNumber": 1,
                "CFMSupplyActual": 310,
                "CFMSupplyCooling": 310,
                "CFMSupplyHeating": 220,
                "RegistersCalculated": 3,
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
            {
                "Identifier": 3,
                "Number": 3,
                "Description": "Sunroom",
                "SystemNumber": 1,
                "CFMSupplyActual": 120,
                "CFMSupplyCooling": 120,
                "CFMSupplyHeating": 100,
                "RegistersCalculated": 1,
            },
        ]
    },
}

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("alias", nargs="?", help="Model alias (default: snowdon-26)")
parser.add_argument("--model", dest="model", default="snowdon-26", help="Model alias (default: snowdon-26)")
parser.add_argument("--keep", action="store_true", help="Leave Revit open after a pass")
parser.add_argument("--session", help="Share an open Revit session by name")
parser.add_argument("--when-idle", type=float, default=None, help="Optional (kp-pc only; default off): wait for N idle minutes")
options = parser.parse_args()
alias = options.alias or options.model

with Drive("j-takeoffs-compare") as d:
    d.setup("--web", "--model", f"{alias}=A.rvt")
    shared, project = d.root / "shared", f"Projects/{d.tag}takeoffs"
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)

    synthetic = d.evidence / "synthetic"
    synthetic.mkdir(exist_ok=True)

    def seed_report(name, tables):
        spec = synthetic / f"{name}-spec.json"
        file_path = synthetic / f"{name}.r10"
        spec.write_text(json.dumps({"filePath": str(file_path), "tables": tables}), encoding="utf-8")
        return json.loads(d.command(f"seed synthetic {name} into HeavyReadCache", "node", "--input-type=module", "-e",
                                    SEED_REPORT, spec, cwd="ts/apps/host", env={"PE_LANE": "dev"}))

    v1 = seed_report("synthetic-v1", REPORT_V1)
    v2 = seed_report("synthetic-v2", REPORT_V2)

    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, env=firm, limit=1200)
    doc = d.document()
    target = doc["key"]
    d.act("choose the project folder", "project.home.set", {"path": project}, doc)

    levels = d.value("plans", "rooms.plans", doc)["levels"]
    floors = [row["view"] for level in levels for row in level["views"] if row["type"] == "FloorPlan"]
    d.check("model has at least one FloorPlan", floors, levels)

    # Part A: Takeoffs SVG thumbnails + UniqueId adoption
    takeoff_view = None
    regions = None
    for index, view in enumerate(floors[:5], 1):
        regions = d.script(f"draw two designer regions, plan {index}", REGIONS, doc, input={"view": view, "x": 0.0, "y": 0.0})
        if regions["visible"]:
            takeoff_view = view
            break
    d.check("a plan shows both designer regions", takeoff_view and regions and regions["visible"], regions)
    listed = lambda name: {row["uniqueId"]: row for row in d.value(name, "takeoffs.adoption", doc, views=[takeoff_view])["rows"]}
    chosen, other = regions["made"]
    offered = listed("regions before adoption")
    d.check("Takeoffs offers both regions, neither adopted", all(not offered[uid]["adopted"] for uid in (chosen, other)), offered)
    sizes = [round(row["sqft"]) for row in offered.values()]
    d.check("the chosen region's area uniquely names its row", sizes.count(round(offered[chosen]["sqft"])) == 1, sizes)

    def page(step, **plan):
        d.keep("j-takeoffs-compare", plan, numbered=False)
        d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/j-takeoffs-compare.ts",
                  d.origin, target, d.evidence, step, limit=900, cwd="ts")

    page("takeoffs", view=takeoff_view, uniqueId=chosen, area=f"{round(offered[chosen]['sqft'])} sf", name="Guest wing", tag="S-2")

    kept_in_revit = {row["uniqueId"]: row for row in d.read("regions in Revit after adoption", "takeoffs.candidates", {"view": takeoff_view}, doc=doc)["regions"]}
    d.check("both regions kept their UniqueId in Revit", {chosen, other} <= kept_in_revit.keys(), sorted(kept_in_revit))
    written = json.loads(kept_in_revit[chosen]["blob"] or "{}")
    d.check("Revit holds the adopted name and system tag", (written.get("name"), written.get("systemTag")) == ("Guest wing", "S-2"), kept_in_revit[chosen])
    d.check("the unchosen region was left alone", kept_in_revit[other].get("role") != "zoning-region", kept_in_revit[other])
    d.check("Takeoffs reads the chosen region back as adopted", listed("regions after adoption")[chosen]["adopted"])

    # Part B: Synthetic report v1 -> v2 -> Report-revision diff in House pane
    room_view = floors[0]

    def draw_room(name, west, south):
        route, at = "/pe/route-state/rooms", f"?target={quote(target, safe='')}"
        d.http(f"stage room {name}", "POST", f"{route}/apply{at}", {
            "expectedRevision": d.http("rooms revision", "GET", route + at)["revision"],
            "press": str(uuid.uuid4()),
            "label": f"Draw {name}",
            "patches": [{"path": ["writeIntent", "rooms.draw", "edit"], "value": {"value": {
                "view": room_view, "name": name,
                "loops": [[[west, south], [west + 12, south], [west + 12, south + 10], [west, south + 10]]],
            }}}],
        })
        work = {"work": {"key": {"binding": "document", "route": "rooms", "target": target},
                         "revision": d.http("rooms new revision", "GET", route + at)["revision"]}}
        d.act(f"preview room {name}", "rooms.draw.preview", work, doc)
        d.act(f"draw room {name}", "rooms.draw", work, doc)

    draw_room("Living Room", 0.0, 30.0)
    draw_room("Kitchen", 16.0, 30.0)

    def choose_report(report, saw):
        source = {field: report[field] for field in ("fileName", "sha256")}
        d.act(f"choose {report['fileName']}", "decisions.record", {
            "decision": {
                "kind": "value",
                "key": {"product": "loads", "cell": "report", "subject": 'name:["project"]'},
                "label": "Load report",
                "value": source,
                "why": "",
                "citations": [{"path": report["path"], "sha256": source["sha256"], "label": source["fileName"]}],
            },
            "saw": saw,
        }, doc)

    choose_report(v1, [])
    house_v1 = d.value("house under v1", "rooms.house", doc)
    by_name = {row["name"]: row for row in house_v1["rooms"]}
    d.check("Rooms lists both drawn rooms", {"Living Room", "Kitchen"} <= by_name.keys(), sorted(by_name))

    for name, part_id in (("Living Room", 'name:["1"]'), ("Kitchen", 'name:["2"]')):
        d.act(f"match {name}", "rooms.match", {"room": by_name[name]["subject"], "parts": [{"id": part_id}], "saw": by_name[name]["matchSaw"]}, doc)

    matched = {row["name"]: row for row in d.value("matched house", "rooms.house", doc)["rooms"]}
    for name in ("Living Room", "Kitchen"):
        row = matched[name]
        d.act(f"accept airflow for {name}", "rooms.accept-cfm", {
            "room": row["subject"], "use": "CFMSupplyActual", "report": v1["sha256"],
            "cfm": row["offer"]["CFMSupplyActual"], "saw": row["cfmSaw"],
        }, doc)

    accepted = d.value("house with accepted airflow", "rooms.house", doc)
    acc_by_name = {row["name"]: row for row in accepted["rooms"]}
    d.check("both rooms hold accepted airflow and are unchanged",
            all(len(acc_by_name[n]["accepted"]) == 1 and acc_by_name[n]["review"]["state"] == "unchanged" for n in ("Living Room", "Kitchen")),
            acc_by_name)

    choose_report(v2, accepted["report"]["saw"])
    flagged = {row["name"]: row for row in d.value("house under v2", "rooms.house", doc)["rooms"]}
    d.check("Living Room is flagged and kept 240 cfm; Kitchen is unchanged at 160 cfm",
            flagged["Living Room"]["review"]["state"] == "changed"
            and flagged["Living Room"]["accepted"][0]["cfm"] == 240
            and flagged["Kitchen"]["review"]["state"] == "unchanged"
            and flagged["Kitchen"]["accepted"][0]["cfm"] == 160,
            flagged)

    compared = d.value("report changes v1 -> v2", "rooms.report-changes", doc)
    earlier, = compared["earlier"]
    kinds = {row["id"]: row["kind"] for row in earlier["changes"]}
    d.check("report changes lists Living Room changed and Sunroom added (and not Kitchen)",
            kinds == {'name:["1"]': "changed", 'name:["3"]': "added"},
            earlier)

    page("compare", view=room_view, changedRoom="Living Room", addedRoom="Sunroom", unchangedRoom="Kitchen",
         wasCfm="240 cfm", nowCfm="310 cfm", summary="1 changed, 1 added, 0 removed")
