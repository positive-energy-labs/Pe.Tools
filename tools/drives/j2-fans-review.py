"""The rest of journey J2: a person accepts Pea's fan value, undoes that, rejects it, and a write leaves no receipt in the project folder.

    python tools/drives/j2-fans-review.py --on 'J2 fans' --unit HRU108A --keep

It runs in the Revit `j2-fans-live.py --keep` left open, on the copy that drive prepared. The project folder is made inside the run.
"""
import json, subprocess, sys, time, uuid; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

import acceptance
from drive import Drive

option = lambda name, default: next((sys.argv[at + 1] for at, arg in enumerate(sys.argv) if arg == name), default)
UNIT = option("--unit", "HRU108A")
READ = """Result(doc.GetElement(Arg<string>("uniqueId")).LookupParameter("PE_M_Grd_AirFlow").AsValueString());"""

with Drive("j2-live", needs="windows") as d:
    shared = d.root / "shared"
    for folder in ("Software/Pe.Tools", "Projects/j2"):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, "--web",
              env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software" / "Pe.Tools")}, limit=1200)
    doc = d.document(option("--on", "J2 fans"))
    target, route = doc["key"], "/pe/route-state/fans"
    at = f"?target={quote(target, safe='')}"
    d.act("choose the project folder", "project.home.set", {"path": "Projects/j2"}, doc)

    def value(name, read, **args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]

    def stage(name, *patches):
        revision = d.http(f"{name}: revision", "GET", route + at)["revision"]
        d.http(name, "POST", f"{route}/apply{at}", {"expectedRevision": revision, "press": str(uuid.uuid4()), "label": name,
               "patches": [{"path": path, "value": to} for path, to in patches]})
        return {"work": {"key": {"binding": "document", "route": "fans", "target": target},
                         "revision": d.http(f"{name}: new revision", "GET", route + at)["revision"]}}

    prepare = Path(__file__).with_name("j2-demo-model.cs")
    fan = next(port for port in value("fan roster", "fans.roster")["rows"] if port["mark"] == UNIT)
    found = value("the fan calculation", "fans.calc-detail", mode="fan", unitId=fan["unitId"], portIndex=fan["portIndex"])
    d.check("nothing blocks the fan", not found.get("blockers"), found.get("blockers"))
    end = found["paths"]["supply"]["paths"][0]["end"]["elementId"]
    terminal = d.script("the terminal at the end of the longest path", """Result(doc.GetElement(new Autodesk.Revit.DB.ElementId(long.Parse(Arg<string>("id")))).UniqueId);""",
                        doc, input={"id": str(end)})
    d.script("start from known values", prepare, doc, input={"watch": f"{fan['uniqueId']},{terminal}"})
    time.sleep(5)
    cell = ["flows", f"UniqueId:{terminal}", "edit"]
    held = lambda: (d.http("the airflow cell", "GET", route + at)["doc"]["flows"].get(cell[1]) or {}).get("edit") or {}
    written = lambda name: d.act(name, "fans.written", {}, doc)["result"]["values"]
    old = [([segment, key, "edit"], None) for segment in ("flows", "componentDrops", "equipmentFlows", "putBack")
           for key, cellheld in (d.http("what is staged", "GET", route + at)["doc"].get(segment) or {}).items()
           if isinstance(cellheld, dict) and cellheld.get("edit")]
    if old:
        stage("clear old edits", *old)
    before = written("written before")

    page = subprocess.Popen(["node", "--import", "jiti/register", "tests/e2e/fans-review-live.ts", d.origin, target,
                             f"UniqueId:{fan['uniqueId']}#port:{fan['portIndex']}", str(d.evidence),
                             f"On the Fans page, stage an airflow of 150 CFM at air terminal {end}, which fan {UNIT} serves, so I can review it. "
                             "Only stage it. Do not plan or write to Revit."],
                            cwd=acceptance.CHECKOUT / "ts", stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding="utf-8", errors="replace")

    def press(step):
        page.stdin.write(step + "\n")
        page.stdin.flush()
        said = []
        for line in page.stdout:
            said.append(line)
            if line.startswith(f"DONE {step}"):
                break
        d.check(f"the page: {step}", said and said[-1].startswith("DONE"), "".join(said)[-3000:])
        return held()

    try:
        seen = press("stage")
        d.check("Pea staged 150", seen.get("by") == "pea" and seen["value"] == 150 and not seen.get("acceptedBy"), seen)
        seen = press("accept")
        d.check("a person accepted it", seen.get("acceptedBy") == "human", seen)
        seen = press("undo")
        d.check("Undo takes the accept back and leaves Pea's value to review", seen.get("by") == "pea" and seen["value"] == 150
                and not seen.get("acceptedBy"), seen)
        seen = press("reject")
        d.check("Reject clears the value", not seen, seen)
    finally:
        page.stdin.close()
        page.wait(60)
    shown = d.script("the airflow in Revit after the reject", READ, doc, input={"uniqueId": terminal})
    d.check("Revit never changed", shown == "100 CFM" and written("written after the reject") == before, shown)

    staged = stage("write one", (["writeIntent", "edit"], {"value": {"walk": {"unitId": fan["unitId"], "portIndex": fan["portIndex"]}}}), (cell, {"value": 150}))
    time.sleep(5)
    d.act("plan", "sheet.plan", staged, doc)
    applied = d.act("apply", "sheet.apply", staged, doc)["id"]
    d.check("this machine has the receipt", any(row["receipt"] == applied for row in written("what can go back")), applied)
    files = [file for file in shared.rglob("*") if file.is_file()]
    print("  In the shared folder:", json.dumps([str(file.relative_to(shared)) for file in files]), flush=True)
    d.check("the project folder has no receipt", not [str(file) for file in files if applied.encode() in file.read_bytes() or applied in str(file)
                                                      or b"PE_M_Grd_AirFlow" in file.read_bytes()], applied)
