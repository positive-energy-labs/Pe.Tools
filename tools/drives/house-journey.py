"""Journeys J-rooms, J-loads and J-takeoffs-compare: a whole house from its load report, a revised report, calculated loads, and adopted regions.

    python tools/drives/house-journey.py <model alias> <load report> <the revised report> [--tables <the firm's Manual J tables>] --keep

One Pe room is drawn for every report room, under the report's name, in a copy of the model. The model is not the house the reports
describe, so this proves the path of every number and not that a room is the right room. Without --tables, made-up tables are used and
the calculated numbers mean nothing. The reports, the tables and the model are only read; the firm and project folders are made inside the run.
A second Host then reads the same decisions and the revised report from the shared folder. It has no Revit, so it cannot list the rooms.
The adoption comes last: its name and tag are typed half a second apart, and an adoption under the old name is a product fault.
Look at ev/house-changes.png, ev/house-loads.png, ev/house-takeoffs.png and ev/house-adopted.png.
"""
import argparse, hashlib, json, shutil, sys, uuid; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

from drive import Drive

USES = ("CFMSupplyActual", "CFMSupplyCooling", "CFMSupplyHeating")
FIELDS = (*USES, "RegistersCalculated", "VentilationCFM", "PeopleNumber", "LightingWatts", "EquipmentSensible", "EquipmentLatent")
IMPORTED, CALCULATED = "Imported (RHVAC)", "Calculated (Manual J — not ACCA approved)"

CALC_INPUTS = """import { readFileSync, writeFileSync } from "node:fs";
import { createJiti } from "jiti";
const jiti = createJiti(process.cwd() + "/package.json");
const [out, firm] = process.argv.slice(1);
const { house } = await jiti.import("./products/loads/domain/src/two-room-house.fixture.ts");
writeFileSync(`${out}/house.json`, JSON.stringify({ ...house, ventilation: [] }));
if (firm) {
  const { Schema } = await jiti.import("effect");
  const { tablesSchema } = await jiti.import("./products/loads/domain/src/tables.ts");
  const value = JSON.parse(readFileSync(firm, "utf8").replace(/^\uFEFF/u, ""));
  if (!Schema.is(tablesSchema)(value)) throw new Error("The firm tables do not match the Manual J input schema");
} else {
  const { tables } = await jiti.import("./products/loads/domain/src/made-up-tables.fixture.ts");
  writeFileSync(`${out}/tables.json`, JSON.stringify(tables));
}
"""
CENTRES = """using Autodesk.Revit.DB;
Result(((Newtonsoft.Json.Linq.JArray)Input["views"]!).Select(id => (ViewPlan)doc.GetElement(id.ToString())).Select(view => {
    var at = new FilteredElementCollector(doc, view.Id).OfCategory(BuiltInCategory.OST_DuctTerminal).WhereElementIsNotElementType()
        .Select(e => (e.Location as LocationPoint)?.Point).Where(p => p is not null).ToList();
    return new { view = view.UniqueId, count = at.Count, x = at.Count == 0 ? 0 : at.Average(p => p!.X), y = at.Count == 0 ? 0 : at.Average(p => p!.Y) };
}).OrderByDescending(row => row.count).ToList());
"""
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

with Drive("house-journey") as d:
    asked = argparse.ArgumentParser()
    asked.add_argument("alias")
    asked.add_argument("reports", nargs=2, type=Path)
    asked.add_argument("--tables", type=Path)
    options, _ = asked.parse_known_args()
    d.check("both report files exist", all(report.is_file() for report in options.reports))
    made = d.evidence / "made-up"
    made.mkdir(exist_ok=True)
    d.command("prepare the calculation inputs", "node", "--input-type=module", "-e", CALC_INPUTS, made,
              *([options.tables.resolve()] if options.tables else []), cwd="ts")
    home, tables = made / "house.json", options.tables or made / "tables.json"
    d.command("build the report reader", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Debug.R25", "-v", "q", limit=1200)
    d.setup("--web", "--model", f"{options.alias}=A.rvt")
    shared, project = d.root / "shared", f"Projects/{d.tag}house"  # a warm rerun must not see the last one's decisions
    settings = shared / "Software/Pe.Tools/Settings"
    for folder in (settings, shared / project):
        folder.mkdir(parents=True, exist_ok=True)
    (settings / "loads.json").unlink(missing_ok=True)
    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, "--reuse-build",
              env=firm, limit=1200)
    doc = d.document()
    target = doc["key"]
    d.act("choose the project folder", "project.home.set", {"path": project}, doc)
    reports = [Path(shutil.copy(source, d.root / f"{name}{source.suffix}")) for name, source in zip(("first", "revised"), options.reports)]
    first, revised = (d.read(f"read the {path.stem} report", "loads.report", {"path": str(path)}, limit=600) for path in reports)

    house = lambda name: d.value(name, "rooms.house", doc)
    key = lambda cell, subject, product="loads": {"product": product, "cell": cell, "subject": subject}
    record = lambda name, decision, saw: d.act(name, "decisions.record", {"decision": decision, "saw": saw}, doc)
    number = lambda room, field: (room["values"].get(field) or {}).get("value")

    def choose(cell, label, path, source, saw):
        source = {field: source[field] for field in ("fileName", "sha256")}
        record(f"choose {path.name}", {"kind": "value", "key": key(cell, 'name:["project"]'), "label": label, "value": source, "why": "",
                                       "citations": [{"path": str(path), "sha256": source["sha256"], "label": source["fileName"]}]}, saw)

    def draw(room, view, west, south):
        route, at = "/pe/route-state/rooms", f"?target={quote(target, safe='')}"
        d.http("stage a room", "POST", f"{route}/apply{at}", {
            "expectedRevision": d.http("rooms revision", "GET", route + at)["revision"], "press": str(uuid.uuid4()), "label": "Draw a room",
            "patches": [{"path": ["writeIntent", "rooms.draw", "edit"], "value": {"value": {"view": view, "name": room["name"], "loops": [
                [[west, south], [west + 10, south], [west + 10, south + 10], [west, south + 10]]]}}}]})
        work = {"work": {"key": {"binding": "document", "route": "rooms", "target": target},
                         "revision": d.http("rooms new revision", "GET", route + at)["revision"]}}
        d.act("preview the room", "rooms.draw.preview", work, doc)
        d.act("draw the room", "rooms.draw", work, doc)

    def page(step, **plan):
        d.keep("house-journey", {**plan, "marks": [IMPORTED, CALCULATED]}, numbered=False)
        d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/house-journey.ts", d.origin, target, d.evidence, step,
                  limit=900, cwd="ts")

    # The whole house: one room for each report room, on two plans.
    levels = d.value("plans", "rooms.plans", doc)["levels"]
    floors = [next(row["view"] for row in level["views"] if row["type"] == "FloorPlan") for level in levels
              if any(row["type"] == "FloorPlan" for row in level["views"])]
    centres = d.script("where the terminals are on each plan", CENTRES, doc, input={"views": floors})
    d.check("three plans can hold rooms and regions", len(centres) >= 3, centres)
    named = {room["name"] for room in first["rooms"]}
    d.check("every report room has a name of its own", len(named) == len(first["rooms"]) and all(named), len(first["rooms"]))
    half = (len(first["rooms"]) + 1) // 2
    for index, room in enumerate(first["rooms"]):
        plan, place = centres[index // half], index % half
        draw(room, plan["view"], plan["x"] + (place % 6) * 11 - 33, plan["y"] + (place // 6) * 11 - 22)
    choose("report", "Load report", reports[0], first["source"], [])
    drawn = house("the drawn house")
    d.check("Rooms lists the whole house on two plans", {row["name"] for row in drawn["rooms"]} == named and not drawn["unread"]
            and len({row["view"] for row in drawn["rooms"]}) == 2, len(drawn["rooms"]))
    part_of = {room["name"]: f"name:[\"{room['identifier']}\"]" for room in first["rooms"]}
    for row in drawn["rooms"]:
        d.act("match a room", "rooms.match", {"room": row["subject"], "parts": [{"id": part_of[row["name"]]}], "saw": row["matchSaw"]}, doc)
    matched = house("the matched house")
    was = {room["name"]: room for room in first["rooms"]}
    now = {next(old["name"] for old in first["rooms"] if old["identifier"] == room["identifier"]): room for room in revised["rooms"]
           if any(old["identifier"] == room["identifier"] for old in first["rooms"])}
    d.check("every room is offered its report room's airflow", all(row["offer"] and all(
        abs((row["offer"][use] or 0) - (number(was[row["name"]], use) or 0)) <= 0.005 for use in USES) for row in matched["rooms"]))
    for row in matched["rooms"]:
        d.act("accept an airflow", "rooms.accept-cfm", {"room": row["subject"], "use": USES[0], "report": matched["report"]["sha256"],
                                                      "cfm": row["offer"][USES[0]], "saw": row["cfmSaw"]}, doc)
    held = house("the accepted house")
    d.check("every airflow is recorded and unchanged", all(len(row["accepted"]) == 1 and row["review"]["state"] == "unchanged" for row in held["rooms"]),
            len(held["rooms"]))

    # Withdraw one, then revise the report under the rest.
    differs = lambda name, fields: name not in now or any(number(was[name], field) != number(now[name], field) for field in fields)
    changing = [row for row in held["rooms"] if differs(row["name"], USES)]
    d.check("the revision changes at least four rooms' airflow", len(changing) >= 4, len(changing))
    gone = changing[0]
    label = f"Supply airflow for {gone['name']}"
    record("withdraw one airflow", {"kind": "withdrawal", "key": key("supply-cfm", gone["subject"], "rooms"), "label": label, "why": ""}, gone["cfmSaw"])
    choose("report", "Load report", reports[1], revised["source"], held["report"]["saw"])
    flagged = house("the house under the revised report")
    rows = {row["name"]: row for row in flagged["rooms"]}
    d.check("the withdrawn room holds no airflow and no flag", rows[gone["name"]]["accepted"] == [] and rows[gone["name"]]["review"] is None, rows[gone["name"]])
    said = {name: row["review"]["state"] for name, row in rows.items() if name != gone["name"]}
    d.check("exactly the rooms whose airflow the report changed are flagged",
            all((state == "changed") == differs(name, USES) for name, state in said.items() if name in now), said)
    d.check("no accepted airflow moved", all(rows[row["name"]]["accepted"] == row["accepted"] for row in held["rooms"] if row is not gone))
    print(f"  {len(rows)} rooms, {sum(state != 'unchanged' for state in said.values())} flagged, {sum(state == 'unchanged' for state in said.values())} unchanged, 1 withdrawn")

    compared = d.value("report changes", "rooms.report-changes", doc)
    earlier, = compared["earlier"]
    told = {change["id"]: {row["field"] for row in change["fields"]} & set(FIELDS) for change in earlier["changes"] if change["kind"] == "changed"}
    counted = {part_of[name]: {field for field in FIELDS if number(was[name], field) != number(now[name], field)} for name in now}
    d.check("Report changes lists every field that differs and no other", {k: v for k, v in told.items() if v} == {k: v for k, v in counted.items() if v},
            {"told": len(told), "counted": sum(map(bool, counted.values()))})
    d.check("Report changes names the rooms that still rest on the first report", set(earlier["acceptedFor"]) == {
        row["subject"] for row in flagged["rooms"] if row["accepted"]}, len(earlier["acceptedFor"]))
    counts = {kind: sum(change["kind"] == kind for change in earlier["changes"])
              for kind in ("changed", "added", "removed")}
    page("changes", view=changing[1]["view"], room=changing[1]["name"], changes=counts)

    kept, taken = rows[changing[1]["name"]], rows[changing[2]["name"]]
    cfm_key = key("supply-cfm", kept["subject"], "rooms")
    record("keep one airflow", {"kind": "value", "key": cfm_key, "label": f"Supply airflow for {kept['name']}", "value": kept["accepted"][0]["cfm"],
                                "unit": "cfm", "why": "", **kept["keep"]}, kept["cfmSaw"])
    d.act("accept one revised airflow", "rooms.accept-cfm", {"room": taken["subject"], "use": USES[0], "report": flagged["report"]["sha256"],
                                                            "cfm": taken["offer"][USES[0]], "saw": taken["cfmSaw"]}, doc)
    settled = {row["name"]: row for row in house("the settled house")["rooms"]}
    d.check("the kept airflow is unchanged and no longer flagged", settled[kept["name"]]["accepted"][0]["cfm"] == kept["accepted"][0]["cfm"]
            and settled[kept["name"]]["review"]["state"] == "unchanged", settled[kept["name"]])
    d.check("the revised airflow is in effect and not flagged", settled[taken["name"]]["accepted"][0]["cfm"] == taken["offer"][USES[0]]
            and settled[taken["name"]]["review"]["state"] == "unchanged", settled[taken["name"]])
    rest, = d.value("report changes once two are settled", "rooms.report-changes", doc)["earlier"]
    d.check("the two settled rooms left Report changes", set(earlier["acceptedFor"]) - set(rest["acceptedFor"]) == {kept["subject"], taken["subject"]})

    # Loads: refused without tables, then the two kinds side by side.
    calculate = lambda name, status: d.http(name, "POST", "/call", {"key": "loads.calculated", "request": {"path": str(home)}}, status=status, limit=600)
    refusal = json.dumps(calculate("calculate without tables", 422))
    d.check("the refusal says the firm has no tables", "Manual J tables are not installed for this firm." in refusal, refusal)
    before = d.value("loads before", "rooms.loads", doc)
    d.check("only imported loads are shown", before["calculated"] is None and before["imported"]["mark"] == IMPORTED, before)
    (settings / "loads.json").write_text(json.dumps({"manualJTables": str(tables.resolve())}), encoding="utf-8")
    calculated = calculate("calculate with tables", 200)
    choose("house", "Manual J house", home, calculated["source"], [])
    beside = d.value("loads beside", "rooms.loads", doc)
    d.check("the two kinds are marked apart", (beside["imported"]["mark"], beside["calculated"]["mark"]) == (IMPORTED, CALCULATED), beside)
    d.check("neither side holds the other's numbers", beside["imported"] == before["imported"] and not beside["calculated"]["error"]
            and [row["values"] for row in beside["calculated"]["systems"]] == [row["values"] for row in calculated["systems"]])
    d.check("the imported loads are the revised report's", len(beside["imported"]["systems"]) == len(revised["systems"]) and all(
        shown["values"].get(field) == value for shown, stated in zip(sorted(beside["imported"]["systems"], key=lambda row: row["id"]),
        sorted(revised["systems"], key=lambda row: f"name:[\"{row['identifier']}\"]")) for field, value in stated["values"].items()))
    page("loads", view=changing[1]["view"])

    # A second PC: its own home, the same shared folder.
    place = {"folder": project, "set": d.read("the model's decision set", "project.home.get", doc=doc)["set"]}
    mine = d.act("this Host reads the decisions", "decisions.read", place)["result"]
    b = d.peer("b", "--host-only", "--web", "--reuse-build", env=firm)
    theirs = b.act("the second Host reads the decisions", "decisions.read", place)["result"]
    d.check("the second Host has the same decisions", theirs == mine and len(json.dumps(theirs)) > 1000)
    sha = revised["source"]["sha256"]
    copies = [path for path in shared.rglob(f"{sha}*") if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == sha]
    d.check("the revised report is in the shared folder", copies, [str(path) for path in copies])
    again = b.read("the second Host reads the shared report", "loads.report", {"path": str(copies[0])}, limit=600)
    d.check("the second Host reads the same rooms from it", again["rooms"] == revised["rooms"], len(again["rooms"]))

    # Takeoffs: two designer regions on a plan with no rooms; one is adopted on the page.
    for number_of, plan in enumerate(centres[2:7], 1):
        regions = d.script(f"draw two designer regions, plan {number_of}", REGIONS, doc, input={"view": plan["view"], "x": plan["x"], "y": plan["y"]})
        if regions["visible"]:
            break
    d.check("a plan shows both regions", regions["visible"], regions)
    listed = lambda name: {row["uniqueId"]: row for row in d.value(name, "takeoffs.adoption", doc, views=[plan["view"]])["rows"]}
    chosen, other = regions["made"]
    offered = listed("regions before")
    d.check("Takeoffs offers both, adopted by nobody", all(not offered[region]["adopted"] for region in (chosen, other)), offered)
    sizes = [round(row["sqft"]) for row in offered.values()]
    d.check("the chosen region's area names one row", sizes.count(round(offered[chosen]["sqft"])) == 1, sizes)
    page("takeoffs", view=plan["view"], area=f"{round(offered[chosen]['sqft'])} sf", name="Guest wing", tag="S-2")
    # takeoffs.adoption lays the staged name over Revit's, so only Revit's own answer can show what was written.
    kept_in_revit = {row["uniqueId"]: row for row in d.read("regions in Revit after", "takeoffs.candidates", {"view": plan["view"]}, doc=doc)["regions"]}
    d.check("both regions kept their UniqueId", {chosen, other} <= kept_in_revit.keys(), sorted(kept_in_revit))
    written = json.loads(kept_in_revit[chosen]["blob"] or "{}")
    d.check("Revit holds the typed name and tag", (written.get("name"), written.get("systemTag")) == ("Guest wing", "S-2"), kept_in_revit[chosen])
    d.check("the other region was left alone", kept_in_revit[other].get("role") != "zoning-region", kept_in_revit[other])
    d.check("Takeoffs reads the region back as adopted", listed("regions after")[chosen]["adopted"])
