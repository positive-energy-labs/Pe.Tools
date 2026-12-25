"""Journey J-firm-snowdon: Non-PE firm setup on Snowdon (zero PE_ parameters) via Settings, clean Ducts/Fans read, Fan ESP + terminal Flow write/readback/put-back.

    python tools/drives/j-firm-snowdon.py [--model snowdon-26] [--keep] [--session <name>]

Cloud-box ready: <=10 min, self-contained, detached/local model copy only, zero hardcoded user paths, zero private
firm tables or Pea prompts, and --when-idle is OFF by default (Drive still accepts optional --when-idle <minutes>
if passed on kp-pc).

How non-PE equipment ESP is set up inside the detached Snowdon copy:
  Snowdon ships with zero PE_ parameters and no writable static-pressure parameter on mechanical equipment.
  After verifying Snowdon has zero PE_ parameters, this drive adds a plain non-PE instance project parameter
  "Fan ESP" (SpecTypeId.HvacPressure) to OST_MechanicalEquipment seeded to 0.777 in-wg, configures "Fan ESP",
  "Mark", "Flow", and "Pressure Drop" in the Settings page as a person would, writes a fan result to "Fan ESP"
  (plus a terminal "Flow" edit), reads back from Revit, and puts both back.

What proves J-firm-snowdon WRONG (strictly asserted):
  1. The model copy is not detached/local, or Snowdon contains unexpected PE_ parameters.
  2. Configuring Flow / Mark / Fan ESP / Pressure Drop parameter names in Settings fails to save Settings/ducts.json
     in the isolated firm folder, or Settings UI shows any "PE_" text.
  3. Any Host read payload (fans.roster, fans.calc-detail, ducts.snapshot.walk), plan/apply/put-back receipt, or
     visible UI text on /settings, /fans, or /duct-systems contains "PE_".
  4. Writing to "Fan ESP" fails sheet.plan/sheet.apply, "Fan ESP" is not among written values, Revit readback does
     not match the written value, or fans.put-back fails to restore the exact original Revit value.
  5. Any browser Runtime.exceptionThrown occurs.

Judgeable screenshot: ev/j-firm-snowdon.png (Fans page on Snowdon after non-PE Settings configuration).

Split-off kp-pc sub-step (NOT run here):
  - Live Pea prompt on a non-PE firm model (verifying Pea never invents PE_ parameter names in chat).
  - Real client non-PE firm Settings/ducts.json from .private/.
"""
import argparse, json, sys, uuid; sys.path.insert(0, "tools")
from urllib.parse import quote

from drive import Drive

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
INSPECT_PARAMS = """using Autodesk.Revit.DB;
List<string> WritableDoubleParams(BuiltInCategory cat) =>
    new FilteredElementCollector(doc).OfCategory(cat).WhereElementIsNotElementType()
        .SelectMany(e => e.Parameters.Cast<Parameter>())
        .Where(p => !p.IsReadOnly && p.StorageType == StorageType.Double && p.Definition != null)
        .Select(p => p.Definition.Name).Distinct().OrderBy(n => n).ToList();
List<string> AllPeParams(BuiltInCategory cat) =>
    new FilteredElementCollector(doc).OfCategory(cat).WhereElementIsNotElementType()
        .SelectMany(e => e.Parameters.Cast<Parameter>())
        .Select(p => p.Definition?.Name ?? "")
        .Where(n => n.Contains("PE_")).Distinct().OrderBy(n => n).ToList();
Result(new {
    equipDoubles = WritableDoubleParams(BuiltInCategory.OST_MechanicalEquipment),
    termDoubles = WritableDoubleParams(BuiltInCategory.OST_DuctTerminal),
    peParams = AllPeParams(BuiltInCategory.OST_MechanicalEquipment).Concat(AllPeParams(BuiltInCategory.OST_DuctTerminal)).Distinct().ToList(),
});
"""
BIND_FAN_ESP = """using Autodesk.Revit.DB;
const string FanEsp = "Fan ESP";
var equipment = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_MechanicalEquipment).WhereElementIsNotElementType().ToList();
var revit = doc.Application;
using var change = new Transaction(doc, "Bind non-PE Fan ESP parameter");
change.Start();
if (equipment.Count > 0 && equipment[0].LookupParameter(FanEsp) is null) {
    var before = revit.SharedParametersFilename;
    var file = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"pe-snowdon-{Guid.NewGuid():N}.txt");
    System.IO.File.WriteAllText(file, "");
    try {
        revit.SharedParametersFilename = file;
        var group = revit.OpenSharedParameterFile().Groups.Create("FirmFans");
        var categories = revit.Create.NewCategorySet();
        categories.Insert(Category.GetCategory(doc, BuiltInCategory.OST_MechanicalEquipment));
        doc.ParameterBindings.Insert(
            group.Definitions.Create(new ExternalDefinitionCreationOptions(FanEsp, SpecTypeId.HvacPressure)),
            revit.Create.NewInstanceBinding(categories),
            GroupTypeId.Mechanical);
    } finally {
        revit.SharedParametersFilename = before;
        System.IO.File.Delete(file);
    }
    doc.Regenerate();
}
var seeded = 0;
var seedInternal = UnitUtils.ConvertToInternalUnits(0.777, UnitTypeId.InchesOfWater60DegreesFahrenheit);
foreach (var element in equipment) {
    if (element.LookupParameter(FanEsp) is { IsReadOnly: false } p) {
        p.Set(seedInternal);
        seeded++;
    }
}
change.Commit();
Result(new { parameter = FanEsp, equipment = equipment.Count, seeded, seedInternal });
"""
READ_PARAM = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var p = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(x => x.Id.Value == id);
Result(new { hasValue = p.HasValue, raw = p.StorageType == StorageType.Double ? (object)p.AsDouble() : p.AsValueString() });
"""
SET_PARAM = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var p = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(x => x.Id.Value == id);
using var edit = new Transaction(doc, "Seed empty parameter");
edit.Start();
p.Set(p.HasValue ? p.AsDouble() : 1.0);
edit.Commit();
Result(new { raw = p.AsDouble() });
"""


def parse_args():
    parser = argparse.ArgumentParser(description="Journey J-firm-snowdon: Non-PE Settings, clean Fans/Ducts read, Fan ESP write/readback/put-back, zero PE_ text.")
    parser.add_argument("--model", default="snowdon-26", help="Model alias (default: snowdon-26)")
    return parser.parse_known_args()[0]


def pick_param(names: list[str], preferred: tuple[str, ...], keyword: str, fallback: str) -> str:
    for want in preferred:
        if want in names:
            return want
    for name in names:
        if keyword in name.lower() and "PE_" not in name:
            return name
    return fallback


def pe_leaks(payload) -> list[str]:
    text = payload if isinstance(payload, str) else json.dumps(payload)
    hits = []
    start = 0
    while (idx := text.find("PE_", start)) != -1 and len(hits) < 10:
        hits.append(text[max(0, idx - 20):idx + 40])
        start = idx + 3
    return hits


if __name__ == "__main__":
    args = parse_args()
    with Drive("j-firm-snowdon") as d:
        d.setup("--web", "--year", "2026", "--model", f"{args.model}=A.rvt")

        shared = d.root / "shared"
        firm_root = shared / "Software/Pe.Tools"
        (firm_root / "Settings").mkdir(parents=True, exist_ok=True)
        firm_env = {"PE_TOOLS_SHARED_ROOT": str(firm_root)}
        d.command("restart Host on isolated firm folder", "python", "tools/acceptance.py", "host", d.run, "--web", env=firm_env, limit=1200)

        doc = d.document()
        target = doc["key"]
        opened = d.script("verify model copy is detached/local", OPENED, doc)
        d.check("the model copy is apart from its central", opened["detached"] or not opened["workshared"], opened)

        inspected = d.script("inspect Snowdon parameters", INSPECT_PARAMS, doc)
        d.check("Snowdon has zero PE_ parameters on equipment or terminals", not inspected["peParams"], inspected["peParams"])

        bound = d.script("add non-PE Fan ESP parameter to detached Snowdon copy", BIND_FAN_ESP, doc)
        d.check("Fan ESP parameter bound and seeded on mechanical equipment", bound["seeded"] > 0, bound)

        fan_flow = pick_param(inspected["equipDoubles"], ("Flow", "Supply Air Flow", "Air Flow"), "flow", "Flow")
        term_flow = pick_param(inspected["termDoubles"], ("Flow", "Air Flow"), "flow", "revit:Flow")
        term_drop = pick_param(inspected["termDoubles"], ("Pressure Drop",), "pressure", "Pressure Drop")
        req_esp = "Fan ESP"
        mark_param = "Mark"
        chosen_params = {
            "fanFlow": fan_flow,
            "terminalFlow": term_flow,
            "terminalDrop": term_drop,
            "label": mark_param,
            "requiredEsp": req_esp,
        }
        print(f"  Snowdon non-PE parameters: {chosen_params}", flush=True)

        def run_page(step: str, **plan):
            d.keep("j-firm-snowdon", plan, numbered=False)
            d.command(f"browser {step}", "node", "--import", "jiti/register", "tests/e2e/j-firm-snowdon.ts",
                      d.origin, target, str(d.evidence), step, limit=600, cwd="ts")

        run_page("configure-settings", parameters=chosen_params)

        ducts_settings_path = firm_root / "Settings/ducts.json"
        d.check("Settings saved isolated firm Settings/ducts.json", ducts_settings_path.is_file(), str(ducts_settings_path))
        saved_settings = json.loads(ducts_settings_path.read_text(encoding="utf-8"))
        d.check("saved Settings/ducts.json holds non-PE parameters and zero PE_ text",
                saved_settings.get("parameters", {}).get("requiredEsp") == req_esp
                and saved_settings.get("parameters", {}).get("terminalFlow") == term_flow
                and saved_settings.get("parameters", {}).get("label") == mark_param
                and not pe_leaks(saved_settings),
                saved_settings)

        roster = d.value("read fans.roster with non-PE settings", "fans.roster", doc)
        d.check("fans.roster has fans and zero PE_ text", bool(roster["rows"]) and not pe_leaks(roster),
                {"count": len(roster["rows"]), "leaks": pe_leaks(roster)})

        chosen_fan = chosen_calc = None
        for port in roster["rows"]:
            calc = d.value(f"read fan {port.get('mark') or port['unitId']}", "fans.calc-detail", doc,
                           mode="fan", unitId=port["unitId"], portIndex=port["portIndex"])
            d.check(f"fans.calc-detail for {port['unitId']}:{port['portIndex']} has zero PE_ text",
                    not pe_leaks(calc), pe_leaks(calc))
            is_complete = calc.get("claim", {}).get("kind") == "complete" and not calc.get("blockers")
            if chosen_fan is None or (is_complete and not (chosen_calc.get("claim", {}).get("kind") == "complete" and not chosen_calc.get("blockers"))):
                chosen_fan, chosen_calc = port, calc
                if is_complete:
                    break
        d.check("selected a complete fan for Fan ESP write & UI verification",
                chosen_fan is not None and chosen_calc.get("claim", {}).get("kind") == "complete",
                {"fan": chosen_fan, "claim": chosen_calc and chosen_calc.get("claim")})

        route, at = "/pe/route-state/fans", f"?target={quote(target, safe='')}"

        def stage(label: str, *patches):
            rev = d.http(f"{label}: revision", "GET", route + at)["revision"]
            d.http(f"{label}: apply", "POST", f"{route}/apply{at}", {
                "expectedRevision": rev, "press": str(uuid.uuid4()), "label": label,
                "patches": [{"path": path, "value": {"value": to}} for path, to in patches],
            })
            return {"work": {"key": {"binding": "document", "route": "fans", "target": target},
                             "revision": d.http(f"{label}: new revision", "GET", route + at)["revision"]}}

        walk = {"unitId": chosen_fan["unitId"], "portIndex": chosen_fan["portIndex"]}
        terminal_ids = {
            path["end"]["elementId"]
            for side in chosen_calc["paths"].values()
            for path in (side or {}).get("paths") or []
            if path["end"]["kind"] == "terminal"
        }
        walk_snap = d.read("read fan walk for writable terminal", "ducts.snapshot.walk",
                           {"selector": {"kind": "from", **walk, "candidateBoxIn": 36},
                            "slots": {k: v for k, v in chosen_params.items() if v}}, doc=doc)
        d.check("ducts.snapshot.walk has zero PE_ text", not pe_leaks(walk_snap), pe_leaks(walk_snap))
        term = next(
            (n for n in walk_snap.get("nodes", [])
             if n.get("id") in terminal_ids and n.get("uniqueId") and n.get("flowParameter")),
            None,
        )
        d.check("the selected fan port has a terminal with a Flow parameter", term is not None,
                {"walk": walk, "terminals": sorted(terminal_ids), "selected": term and term["id"]})
        flow_fact = next((f.get("value") for f in term.get("facts") or [] if f.get("key") == "flow" and isinstance(f.get("value"), (int, float))), None)
        base_cfm = float(flow_fact) if flow_fact and flow_fact > 0 else 150.0
        target_cfm = round(base_cfm * 1.1) if round(base_cfm * 1.1) != round(base_cfm) else round(base_cfm) + 10

        staged = stage("stage non-PE Fan ESP and terminal Flow write",
                       (["writeIntent", "edit"], {"walk": walk}),
                       (["flows", f"UniqueId:{term['uniqueId']}", "edit"], target_cfm))
        plan_receipt = d.act("plan non-PE write", "sheet.plan", staged, doc)
        d.check("sheet.plan receipt has zero PE_ text", not pe_leaks(plan_receipt), pe_leaks(plan_receipt))

        planned_writes = plan_receipt["result"]["value"]["writes"]
        empty = [c["was"] for w in planned_writes for c in w.get("changes") or [] if c.get("was") and not c["was"]["hasValue"]]
        for was in empty:
            d.script("seed empty parameter before write", SET_PARAM, doc,
                     input={"uniqueId": was["uniqueId"], "parameterId": str(was["parameterId"])})
        if empty:
            d.act("re-plan non-PE write", "sheet.plan", staged, doc)

        apply_receipt = d.act("apply non-PE write", "sheet.apply", staged, doc)
        d.check("sheet.apply receipt has zero PE_ text", not pe_leaks(apply_receipt), pe_leaks(apply_receipt))

        written = [row for row in d.act("list written values", "fans.written", {}, doc)["result"]["values"]
                   if row["receipt"] == apply_receipt["id"]]
        esp_written = next((row for row in written if row["value"]["wrote"].get("parameterName") == req_esp
                            and row["value"]["wrote"].get("uniqueId") == chosen_fan["uniqueId"]), None)
        flow_written = next((row for row in written if row["value"]["wrote"].get("parameterName") == term["flowParameter"]
                             and row["value"]["wrote"].get("uniqueId") == term["uniqueId"]), None)
        d.check("sheet.apply wrote Fan ESP and terminal Flow with zero PE_ text",
                esp_written is not None and flow_written is not None and not pe_leaks(written),
                {"written": [r["value"]["wrote"].get("parameterName") for r in written], "leaks": pe_leaks(written)})

        put_back_rows = [("Fan ESP", esp_written), ("terminal Flow", flow_written)]
        for label, row in put_back_rows:
            wrote_meta = row["value"]["wrote"]
            revit_after = d.script(f"read written {label} back from Revit", READ_PARAM, doc,
                                   input={"uniqueId": wrote_meta["uniqueId"], "parameterId": str(wrote_meta["parameterId"])})
            d.check(f"Revit readback matches written {label}",
                    revit_after["hasValue"] and abs(float(revit_after["raw"]) - float(wrote_meta["rawValue"])) <= 1e-4,
                    {"revit": revit_after, "wrote": wrote_meta})

        put_back_scope = stage("stage put-back for non-PE writes", (["putBack", "edit"], {"values": [
            {"receipt": row["receipt"], "uniqueId": row["value"]["wrote"]["uniqueId"], "parameterId": row["value"]["wrote"]["parameterId"]}
            for _, row in put_back_rows
        ]}))
        d.act("plan put-back", "fans.plan-put-back", put_back_scope, doc)
        restored = d.act("apply put-back", "fans.put-back", put_back_scope, doc)
        d.check("put-back succeeded for all written values with zero PE_ text",
                len(restored["result"]["value"]["values"]) == len(put_back_rows)
                and all(v["putBack"] for v in restored["result"]["value"]["values"]) and not pe_leaks(restored), restored)
        for label, row in put_back_rows:
            wrote_meta, was_meta = row["value"]["wrote"], row["value"]["was"]
            revit_restored = d.script(f"read restored {label} back from Revit", READ_PARAM, doc,
                                      input={"uniqueId": wrote_meta["uniqueId"], "parameterId": str(wrote_meta["parameterId"])})
            d.check(f"Revit {label} matches its original value after put-back",
                    revit_restored["hasValue"] and abs(float(revit_restored["raw"]) - float(was_meta["rawValue"])) <= 1e-4,
                    {"revit": revit_restored, "was": was_meta})

        run_page("verify-ui", fanCode=f"UniqueId:{chosen_fan['uniqueId']}#port:{chosen_fan['portIndex']}",
                 fanMark=chosen_fan.get("mark") or f"#{chosen_fan['unitId']}")
        d.check("judgeable screenshot ev/j-firm-snowdon.png was saved",
                (d.evidence / "j-firm-snowdon.png").is_file() and (d.evidence / "j-firm-snowdon.png").stat().st_size > 1000)
