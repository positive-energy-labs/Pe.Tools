"""Does Pea say truly what moved between two syncs, and can it try a design without touching the model?

    python tools/drives/what-changed.py [--copy-door]

The central, its two locals and a plain copy are made by this run from Revit's own Mechanical template, with one lone duct and a duct run with a 2 in gap.
Every read and action is the call Pea's tools send. A script in Revit is the second path.
  never synced   two unknown sync ids answer a gap that says why no sync was kept and what can be compared
  moved          local A syncs, moves the lone duct by a known vector and syncs again. The two ids come from shell.activity. The comparison lists
                 that duct alone, and to minus from is the vector. Local B, after Reload Latest, reads the duct there.
  chain          the vector lays the lone duct across the gapped run at x = 14. A Space sweep down that run, its own ducts left out, is full-clear
                 before the move and full-blocked after it, by the very UniqueId the comparison named. A script reads that box from Revit.
                 The plan cut there, with the box it left dashed and the box it is in filled red, becomes a picture on a Page. Local B still
                 answers full-clear until it reloads latest.
  attached       a rehearsal on local A runs nothing and names the copy door; local A still borrows nothing
  options        on the plain copy: list is empty, fork today, propose a run, compare today with the option, list again
  rehearsed      joining the 2 in gap on the plain copy confirms and names what it made; Revit reads the same elements as before
  copy door      with --copy-door, the steps the refusal names are taken from local A: a disposable copy in its own Revit, saved without
                 worksets, forked and rehearsed. It starts and stops a second Revit.
ANSWER lines carry what each state returned.
"""
import json, shutil, sys, time, uuid; sys.path.insert(0, "tools")

from pathlib import Path

from drive import Drive, ticks_to_utc_iso

BY = [3.0, -40.0, -0.25]
RUN_FROM, RUN_TO, RUN_FT = [3, 0, 10], [17, 0, 10], 1.0
ROOM = [-2, -8, 8, 22, 12, 12]

SEED = """using System.IO;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var seed = app.Application.NewProjectDocument(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
    $"Autodesk\\\\RVT {app.Application.VersionNumber}\\\\Templates\\\\English-Imperial\\\\Mechanical-Default.rte"));
string lone = "", left = "", right = "";
string[] run = {};
using (var t = new Transaction(seed, "Drive: ducts")) {
    t.Start();
    var system = new FilteredElementCollector(seed).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>().First(s => s.SystemClassification == MEPSystemClassification.SupplyAir).Id;
    var type = new FilteredElementCollector(seed).OfClass(typeof(DuctType)).Cast<DuctType>()
        .First(d => d.Shape == ConnectorProfileType.Round && d.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Elbows) > 0).Id;
    var level = new FilteredElementCollector(seed).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First().Id;
    Duct Make(XYZ p, XYZ q) {
        var d = Duct.Create(seed, system, type, level, p, q);
        d.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM).Set(1.0);
        return d;
    }
    XYZ At(double x, double y) => new XYZ(x, y, 10);
    var gap = 2.0 / 12;
    var ring = new[] { Make(At(0, 0), At(10, 0)), Make(At(10 + gap, 0), At(20, 0)), Make(At(20, 0), At(20, 10)), Make(At(20, 10), At(0, 10)), Make(At(0, 10), At(0, 0)) };
    var alone = Make(new XYZ(11, 34, 10.25), new XYZ(11, 46, 10.25));
    seed.Regenerate();
    Connector End(Element e, XYZ near) => ((MEPCurve)e).ConnectorManager.Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End).OrderBy(c => c.Origin.DistanceTo(near)).First();
    foreach (var (x, y, corner) in new[] { (1, 2, At(20, 0)), (2, 3, At(20, 10)), (3, 4, At(0, 10)), (4, 0, At(0, 0)) })
        seed.Create.NewElbowFitting(End(ring[x], corner), End(ring[y], corner));
    var (a, b) = (End(ring[0], At(10, 0)), End(ring[1], At(10 + gap, 0)));
    (lone, left, right) = (alone.UniqueId, $"{a.Owner.Id.Value}:{a.Id}", $"{b.Owner.Id.Value}:{b.Id}");
    run = new[] { ring[0].UniqueId, ring[1].UniqueId };
    t.Commit();
}
seed.SaveAs(Arg<string>("plain"));
seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
var save = new SaveAsOptions();
save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
seed.SaveAs(Arg<string>("central"), save);
seed.Close(false);
foreach (var name in new[] { "a", "b" })
    WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>(name)));
Result(new { lone, left, right, run });"""

MOVE = """using Autodesk.Revit.DB;
var by = Arg<double[]>("by");
Transact("Drive: move the lone duct", () => ElementTransformUtils.MoveElement(doc, doc.GetElement(Arg<string>("id")).Id, new XYZ(by[0], by[1], by[2])));
Result(true);"""

WHERE = """using Autodesk.Revit.DB;
if (Arg<bool>("reload")) doc.ReloadLatest(new ReloadLatestOptions());
var p = ((LocationCurve)doc.GetElement(Arg<string>("id")).Location).Curve.GetEndPoint(0);
Result(new[] { p.X, p.Y, p.Z });"""

BOX = """var e = doc.GetElement(Arg<string>("id"));
var box = e.get_BoundingBox(null);
Result(new { elementId = e.Id.Value, category = e.Category?.Name, min = new[] { box.Min.X, box.Min.Y, box.Min.Z }, max = new[] { box.Max.X, box.Max.Y, box.Max.Z } });"""

HELD = """using Autodesk.Revit.DB;
var all = new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements();
using var sha = System.Security.Cryptography.SHA256.Create();
var text = string.Join("\\n", all.OrderBy(e => e.Id.Value).Select(e => $"{e.Id.Value} {e.VersionGuid}"));
Result(new { elements = all.Count, print = Convert.ToHexString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(text))), modified = doc.IsModified,
    borrowed = doc.IsWorkshared ? all.Count(e => WorksharingUtils.GetCheckoutStatus(doc, e.Id) == CheckoutStatus.OwnedByCurrentUser) : 0 });"""

RUN = {"id": "main-b", "kind": "add", "shape": {"category": "Ducts", "run": {"start": [0, 20, 10], "end": [20, 20, 10], "profile": {"kind": "round", "diameterFt": 1}}}}


def say(what, value):
    print(f"ANSWER {what}", json.dumps(value, ensure_ascii=False)[:3000], flush=True)


def plan_page(pieces, left, now):
    xs = [p[i] for p in pieces for i in range(0, len(p) - 1, 2)] + [left["minX"], left["maxX"], now["minX"], now["maxX"]]
    ys = [p[i] for p in pieces for i in range(1, len(p), 2)] + [left["minY"], left["maxY"], now["minY"], now["maxY"]]
    rect = lambda b, ink: f'<rect x="{b["minX"]:.2f}" y="{-b["maxY"]:.2f}" width="{b["maxX"] - b["minX"]:.2f}" height="{b["maxY"] - b["minY"]:.2f}" {ink}/>'
    rings = "".join(f'<polygon points="{" ".join(f"{p[i]:.2f},{-p[i + 1]:.2f}" for i in range(0, len(p) - 1, 2))}"/>' for p in pieces)
    svg = (f'<svg viewBox="{min(xs) - 1:.2f} {-max(ys) - 1:.2f} {max(xs) - min(xs) + 2:.2f} {max(ys) - min(ys) + 2:.2f}" width="600">'
           f'<g fill="#9aa4b1" stroke="#555" stroke-width="0.05">{rings}</g>'
           f'<line x1="{RUN_FROM[0]}" y1="{-RUN_FROM[1]}" x2="{RUN_TO[0]}" y2="{-RUN_TO[1]}" stroke="#1f6feb" stroke-width="0.2"/>'
           + rect(left, 'fill="none" stroke="#d1242f" stroke-width="0.12" stroke-dasharray="0.5 0.3"')
           + rect(now, 'fill="#d1242f" fill-opacity="0.6" stroke="#d1242f" stroke-width="0.1"') + "</svg>")
    return f"<!doctype html><html><head><title>What moved into the run</title></head><body>{svg}</body></html>"


with Drive("what-changed", needs="windows") as d:
    d.command("build the Space runner the Host asks", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "-c", "Release", "-v", "q", limit=600)
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    began = int(time.time() * 1000)
    folder = d.root / "docs" / f"{d.tag}changed"
    folder.mkdir()
    file = {name: folder / f"{d.tag}changed-{name}.rvt" for name in ("plain", "central", "a", "b")}
    made = d.script("make a plain model, a central and two locals", SEED, d.document(), input={k: str(v) for k, v in file.items()}, limit=900)
    say("made", made)
    lone = made["lone"]
    heal = {"kind": "duct-heal", "ductHeal": {"groups": [{"group": "gap", "items": [{"key": "gap", "kind": "join", "end": made["left"], "other": made["right"]}]}]}}

    def opened(name):
        d.open_model(f"open {name}", file[name])
        return d.document(file[name].name)

    def lifetime(doc, session=None):
        session = session or d.active_session_id()
        status = d.sdk("the Revit to act on", "session", "status", "--launch", session)
        process = (status.get("session") or status).get("process") or {}
        return {"session": {"selection": {"id": session}, "process": {
            "pid": process.get("pid"),
            "processStartUtc": process.get("processStartUtc") or ticks_to_utc_iso(process["startTimeUtcTicks"]),
            "executable": process.get("executable") or process.get("executablePath") or "Revit.exe"}},
            **({"document": {k: doc[k] for k in ("key", "fence")}} if doc else {})}

    def sync(name, doc):
        d.act(name, "instances.save", lifetime(doc) | {"to": {"kind": "central"}, "release": "all"}, doc)

    def syncs(count):
        ask = {"read": "shell.activity", "args": {"fromMs": began, "toMs": int(time.time() * 1000) + 60_000, "newestFirst": True}}

        def probe():
            answer = d.request("POST", "/pe/reads/value", ask)
            d.keep("shell.activity", answer)
            rows = [r for r in (answer["body"].get("value") or {}).get("rows", []) if r["source"] == "sync"] if answer["status"] == 200 else []
            return rows if len(rows) == count else None
        return d.until(f"shell.activity lists {count} sync rows", probe, 120)

    def compare(name, before, after):
        return d.read(name, "document.sync.compare", {"before": before, "after": after})

    def fork(doc, name):
        return d.act(f"fork {name}", "alternatives.fork", {"document": doc["key"], "name": name}, {"kind": "host"})["result"]

    def rehearse(name, doc, design):
        with d.step(name) as row:
            answer = d.request("POST", "/call", {"key": "rehearsal.run", "request": heal | {"alternative": {"id": design["alternativeId"], "revision": design["revision"]}}}, doc=doc, limit=600)
            row["evidence"] = str(d.keep(name, answer))
        return answer

    def space(name, doc, question):
        return d.read(name, "space.query", {"documentKey": doc["key"], "question": question}, doc=doc, limit=900)

    def sweep(name, doc):
        own = [{"documentKey": doc["key"], "placement": {"hostDocumentKey": doc["key"], "linkUniqueId": None}, "subjectUniqueId": id} for id in made["run"]]
        got = space(name, doc, {"kind": "sweep", "sweep": {"region": {"kind": "box", "box": ROOM}, "polyline": [RUN_FROM, RUN_TO],
                    "widthFt": RUN_FT, "heightFt": RUN_FT, "clearanceFt": 0, "filter": {"exclusions": own}}})
        answer = got.get("answer") or {}
        says = {"status": got["status"], "asOf": got["asOf"], "verdict": answer.get("verdict"), "gap": got.get("gap"),
                "basis": (got.get("provenance") or {}).get("basis"), "names": [o["handle"]["uniqueId"] for o in answer.get("obstructions", [])]}
        say(name, says)
        return says

    none = compare("compare a model nobody synced", str(uuid.uuid4()), str(uuid.uuid4()))
    say("never synced", none)
    d.check("never synced: a gap that says why and what to do", none["status"] == "gap" and all("not workshared" in g["reason"] and "can be compared" in g["reason"] for g in none["gaps"]), none)

    a, b = opened("a"), opened("b")
    first_at = d.script("where the duct is", WHERE, a, input={"id": lone, "reload": False})
    sync("sync local A", a)
    before = sweep("chain: is the run clear before the move", a)
    d.check("chain: clear, as of now", (before["verdict"], before["asOf"]) == ("full-clear", "now"), before)
    d.script("move the lone duct", MOVE, a, input={"id": lone, "by": BY})
    sync("sync local A again", a)
    rows = sorted(syncs(2), key=lambda r: r["at"])
    say("sync rows", rows)
    d.check("both syncs kept a capture", [r["captureOutcome"] for r in rows] == ["captured", "captured"], rows)
    changed = compare("compare the two syncs", rows[0]["id"], rows[1]["id"])
    say("compared", changed)
    d.check("only the lone duct moved", changed["status"] == "compared" and [m["uniqueId"] for m in changed["moved"]] == [lone]
            and not changed["arrived"] and not changed["departed"], changed)
    left, now = changed["moved"][0]["from"], changed["moved"][0]["to"]
    by = [now[k] - left[k] for k in ("minX", "minY", "minZ")]
    d.check("its boxes say how far", all(abs(x - y) < 1e-3 for x, y in zip(by, BY)), by)

    after = sweep("chain: is the run clear after the move", a)
    d.check("chain: blocked, first by the duct the comparison named", (after["verdict"], after["names"][:1]) == ("full-blocked", [changed["moved"][0]["uniqueId"]]), after)
    seen = d.script("read the blocking element from Revit", BOX, a, input={"id": after["names"][0]})
    say("Revit reads the blocking element", seen)
    d.check("chain: its box in Revit crosses the run", seen["category"] == "Ducts" and all(
        seen["min"][i] < max(RUN_FROM[i], RUN_TO[i]) + RUN_FT / 2 and seen["max"][i] > min(RUN_FROM[i], RUN_TO[i]) - RUN_FT / 2 for i in range(3)), seen)
    cut = space("chain: the plan cut at the run", a, {"kind": "slice", "slice": {"region": {"kind": "box", "box": ROOM}, "z0": 9.75, "z1": 10.25, "maxPieces": 4000}})
    pieces = [piece for element in (cut.get("answer") or {}).get("elements", []) for piece in element["pieces"]]
    d.check("chain: the cut has lines to draw", pieces, cut)
    page = d.act("draw the clash on a Page", "page.publish", {"kind": "page", "slug": "what-moved", "title": "What moved into the run", "html": plan_page(pieces, left, now)}, {"kind": "host"})["result"]
    png = Path(page["capturePath"]) if page.get("capturePath") else None
    d.check("chain: the Page answers with a picture", png and png.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" and png.stat().st_size > 5000, page)
    picture = d.path("what-moved", ".png")
    shutil.copyfile(png, picture)
    say("the picture", str(picture))
    behind = sweep("chain: local B before it reloads", b)
    d.check("chain: local B has not seen the move", behind["verdict"] == "full-clear", behind)
    there = d.script("local B reloads latest and reads the duct", WHERE, b, input={"id": lone, "reload": True})
    say("local B reads the duct at", there)
    d.check("local B reads the same move", all(abs(there[i] - first_at[i] - BY[i]) < 1e-3 for i in range(3)), {"was": first_at, "is": there})

    level = sweep("chain: local B after it reloads", b)
    d.check("chain: local B now meets the same duct", (level["verdict"], level["names"][:1]) == ("full-blocked", [lone]), level)

    held = d.script("what local A holds before", HELD, a)
    design = fork(a, "Join the gap")
    refused = rehearse("rehearse on the attached local", a, design)
    say("attached", refused)
    d.check("attached: nothing ran and the copy door is named", all(word in json.dumps(refused["body"]) for word in ("Nothing ran", "instances.open", "copy: true", "strip")), refused)
    kept = d.script("what local A holds after", HELD, a)
    d.check("local A is unchanged and borrows nothing more", kept == held, {"before": held, "after": kept})

    plain = opened("plain")
    listed = d.read("list the plain model's options", "alternatives.list", {"document": plain["key"]})
    d.check("no options yet", listed == {"alternatives": []}, listed)
    held = d.script("what the plain model holds before", HELD, plain)
    option = fork(plain, "One bay over")
    option = d.act("propose a run", "alternatives.edit", {"alternativeId": option["alternativeId"], "expectedRevision": 0, "edits": [RUN]}, {"kind": "host"})["result"]
    both = d.read("compare today with the option", "decision.compare", {"document": plain["key"], "left": {"kind": "live"}, "right": {"kind": "alternative", "alternativeId": option["alternativeId"]}}, doc=plain)
    say("today and the option", both["diff"])
    d.check("only the option holds the run", RUN["id"] in json.dumps(both["right"]["work"]) and RUN["id"] not in json.dumps(both["left"]["work"]), both["diff"])
    listed = d.read("list the options again", "alternatives.list", {"document": plain["key"]})
    d.check("the option is listed at its revision", [(row["alternativeId"], row["latest"]) for row in listed["alternatives"]] == [(option["alternativeId"], 1)], listed)

    def confirmed(name, doc, design):
        ran = rehearse(name, doc, design)
        say(name, ran)
        body = ran["body"]
        d.check(f"{name}: confirmed, the gap joined, something made", ran["status"] == 200 and body["state"] == "confirmed" and body["ductHeal"]["counts"]["planned"] == 1 and body["createdUniqueIds"], body)

    confirmed("rehearse the join on the plain copy", plain, option)
    kept = d.script("what the plain model holds after", HELD, plain)
    d.check("Revit reads the plain model unchanged", kept == held, {"before": held, "after": kept})

    if "--copy-door" in sys.argv:
        had = {row["sdkSessionId"] for row in d.sessions()}
        d.act("save local A first, so the copy holds today", "instances.save", lifetime(a) | {"to": {"kind": "self"}}, a)
        d.act("open a disposable copy in its own Revit", "instances.open", {"source": str(file["a"]), "copy": True, "into": {"start": {"year": "2026", "owner": "pea", "addins": "off"}}}, {"kind": "host"}, limit=1200)
        copy = d.until("the Host lists the copy", lambda: next((row for row in d.sessions() if row["sdkSessionId"] not in had and row["openDocuments"]), None), 300)
        try:
            doc = copy["openDocuments"][0]
            doc |= {"target": {"kind": "document", "key": doc["key"], "fence": doc["fence"]}}
            d.act("save it without worksets", "instances.save", lifetime(doc, copy["sdkSessionId"]) | {"to": {"kind": "save-as", "out": str(folder / "try.rvt"), "worksets": "strip"}}, doc)
            doc = d.until("the Host lists the saved copy", lambda: next((x for row in d.sessions() if row["sdkSessionId"] == copy["sdkSessionId"] for x in row["openDocuments"] or [] if (x["path"] or "").lower().endswith("try.rvt")), None), 120)
            confirmed("rehearse on the copy the refusal asked for", doc, fork(doc, "Join the gap"))
        finally:
            d.act("stop the copy's Revit", "instances.stop", lifetime(None, copy["sdkSessionId"]) | {"unsaved": "discard"}, {"kind": "sdk-session", "selection": {"id": copy["sdkSessionId"]}})
