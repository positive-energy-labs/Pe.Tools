"""Does the Host keep and use what Revit says about a model's project folder: without a folder, with one, and for a copy of the model?

    python tools/drives/project-folder-kept.py [--session a | --unbound]

With --unbound, only this: Revit never has a model with a folder, then it is closed, and a decision is recorded in a project folder.
It ends by stopping its Revit, to record a decision with Revit closed. Everything it writes is in the run's own folder. It never prints the sign-in.
"""
import difflib, json, re, sqlite3, sys, time, uuid; sys.path.insert(0, "tools")
from contextlib import closing
from pathlib import Path

import acceptance
from drive import Drive


def sign_in_kept(run):
    for file in Path(acceptance.load(run)["home"]).rglob("pe.db"):
        with closing(sqlite3.connect(f"file:{file.as_posix()}?mode=ro", uri=True)) as db:
            if db.execute("select 1 from kv where key = 'last-person'").fetchone():
                return True
    return False


def value(name, amount):
    return {"decision": {"kind": "value", "key": {"product": "drive", "cell": "airflow", "subject": "UniqueId:synthetic-1"}, "label": name,
                         "why": "synthetic, made by a drive", "value": amount, "unit": "CFM"}, "saw": []}


def begin(d):
    """Revit on a clean model, and a Host whose shared folders are inside this run. Returns the project folder and a check of what was read."""
    d.setup("--web", "--year", "2026", "--model", "snowdon-26=A.rvt")
    shared = d.root / "shared"
    for folder in ("Software/Pe.Tools", "Projects/alpha"):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, "--web",
              env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software" / "Pe.Tools")})
    return shared / "Projects" / "alpha", lambda receipt, amount: d.check(
        f"the decision {amount} is there", f'"value": {amount}' in json.dumps(receipt["result"]), receipt["result"])


def unbound(d):
    d.check("the model has no folder", d.read("the model's folder", "project.home.get", doc=d.document())["state"] == "unbound", d.last)
    d.until("the sign-in is kept", lambda: sign_in_kept(d.run), 30)


if "--unbound" in sys.argv:
    with Drive("folder-unbound") as d:
        _, heard = begin(d)
        unbound(d)
        d.sdk("stop Revit", "session", "stop", "--id", f"acc-{d.run}", "--unsaved", "discard")
        place = {"folder": "Projects/alpha", "set": uuid.uuid4().hex}
        d.act("record with Revit closed", "decisions.record", place | value("with Revit closed", 175))
        heard(d.act("read it back", "decisions.read", place), 175)
    sys.exit()

with Drive("folder-kept") as d:
    project, heard = begin(d)
    ribbon = lambda name, doc: d.read(name, "toolbar.ribbon.read", doc=doc)["projectHome"]
    home = lambda name, doc: d.read(name, "project.home.get", doc=doc)

    unbound(d)
    model = d.document()

    d.act("choose the project folder", "project.home.set", {"path": "Projects/alpha"}, model)
    stamp = home("the model with a folder", model)
    print("ANSWER Revit's fields", sorted(stamp), flush=True)
    time.sleep(5)
    d.act("record for the model alone", "decisions.record", value("with Revit open", 150), model)
    heard(d.act("read for the model alone", "decisions.read", {}, model), 150)

    target = model["key"]
    ducts = lambda name, read, **args: d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]
    names = [row["name"] for row in ducts("the duct systems", "ducts.overview")["rows"]]
    for system in names[:12]:
        before = ducts(f"the calculation of {len(d.steps)}", "ducts.pricing", system=[system])["survey"]
        unit = next((number for number, held in before["roles"].items() if held["role"] == "fan"), None)
        if unit:
            break
    d.check("a system has a unit that counts as a fan", unit, names[:12])
    unique = d.script("the unit's UniqueId", "Result(doc.GetElement(new Autodesk.Revit.DB.ElementId(long.Parse(Arg<string>(\"id\")))).UniqueId);", model, input={"id": unit})

    def page(name, words=""):
        file = d.evidence / f"{d.tag}ducts-{name}"
        d.command(f"Duct systems {name}", "node", "--import", "jiti/register", "tests/e2e/duct-decision.ts", d.origin, target, system, file, words, cwd="ts")
        return Path(f"{file}.txt").read_text(encoding="utf-8").splitlines()

    was = page("before")
    why = "Transfer fan, synthetic."
    d.act("record that the unit is no fan", "decisions.record", {"saw": [], "decision": {
        "kind": "value", "key": {"product": "ducts", "cell": "roles", "subject": f"UniqueId:{unique}"}, "label": "drive unit", "value": "passive", "why": why}}, model)
    after = ducts("the calculation with the decision", "ducts.pricing", system=[system])["survey"]
    d.check("the calculation uses the decision", after["roles"][unit]["role"] == "passive" and after != before, after["roles"][unit])
    now = page("after", why)
    changed = [line for line in difflib.unified_diff(was, now, lineterm="", n=0) if not line.startswith(("---", "+++", "@@"))]
    d.keep("what the page changed", changed)
    d.check("the page shows the decision, and did not before", why not in "\n".join(was), None)
    print(f"ANSWER Duct systems changed {len(changed)} lines; read ducts-before and ducts-after", flush=True)

    copied = Path(model["path"]).with_name(f"{d.tag}-copy.rvt")
    d.script("save the model", "doc.Save(); Result(true);", model)
    d.script("save it as a copy", "doc.SaveAs(Arg<string>(\"path\")); Result(true);", model, input={"path": str(copied)})
    copy = d.document(copied.name)
    d.check("Revit says it was moved or copied", home("the copy", copy)["state"] == "moved-or-copy", d.last)
    d.until("the ribbon asks whether it was moved or copied", lambda: ribbon("ribbon of the copy", copy) == "moved-or-copy", 30)
    d.act("no decisions before the answer", "decisions.read", {}, copy, refused="Answer moved or copy first")

    held = lambda of: {file.name: file.read_bytes() for file in project.rglob("*") if file.is_file() and of in file.parts}
    original = held(stamp["set"])
    d.check("the original's decisions are files in the project folder", original, sorted(str(file) for file in project.rglob("*")))
    away = project.with_name("alpha-away")
    project.rename(away)
    try:
        d.act("a copy whose decisions cannot be read is refused", "project.home.answer", {"answer": "copy"}, copy, refused="cannot be reached")
    finally:
        away.rename(project)
    d.check("the refusal left the model unanswered", home("after the refusal", copy)["state"] == "moved-or-copy", d.last)
    d.act("answer copy", "project.home.answer", {"answer": "copy"}, copy)
    fresh = home("the copy after the answer", copy)
    d.check("the copy has its own set", fresh["state"] == "bound" and fresh["set"] != stamp["set"] and fresh["from"] == stamp["set"], fresh)
    heard(d.act("read for the copy alone", "decisions.read", {}, copy), 150)

    d.check("the original's decisions were copied into the copy's set", set(original) <= set(held(fresh["set"])), [sorted(original), sorted(held(fresh["set"]))])
    d.check("the original's decisions are unchanged", held(stamp["set"]) == original, None)

    seen = {}
    for op in ("ducts.snapshot.roster", "revit.context.summary", "revit.catalog.warnings", "revit.catalog.schedules", "revit.catalog.project-index", "rooms.roster"):
        answer = d.request("POST", "/call", {"key": op, "request": {}}, doc=copy)
        words = json.dumps(answer["body"])
        d.keep(f"answer of {op}", answer["body"])
        seen[op] = {"status": answer["status"], "characters": len(words), "dates": sorted(set(re.findall(r'"(\d{4}-\d\d-\d\dT[^"]+)"', words)))[:3],
                    "nulls": words.count(": null"), "upper-case names": len(set(re.findall(r'"([A-Z]\w*)": ', words)))}
        print(f"ANSWER {op} {json.dumps(seen[op])}", flush=True)
    d.check("operations that have nothing to do with the folder still answer", all(one["status"] == 200 for one in seen.values()), seen)
    dates = [date for one in seen.values() for date in one["dates"]]
    d.check("a date comes back in UTC", dates and all(date.endswith("Z") or date.endswith("+00:00") for date in dates), dates)

    session = f"acc-{d.run}"
    d.sdk("stop Revit", "session", "stop", "--id", session, "--unsaved", "discard")
    place = {"folder": stamp["path"], "set": stamp["set"]}
    saw = d.act("read with Revit closed", "decisions.read", place)["result"]
    print("ANSWER read with Revit closed", json.dumps(saw)[:200], flush=True)
    late = value("with Revit closed", 175)
    late["decision"]["key"]["cell"] = "airflow-closed"
    d.act("record with Revit closed", "decisions.record", place | late)
    heard(d.act("read it back", "decisions.read", place), 175)
