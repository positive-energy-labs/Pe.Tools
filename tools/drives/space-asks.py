"""Does Space answer a coworker's fit question on a real model: now, after the model moved, with a link unloaded, and closed?

    python tools/drives/space-asks.py [--model snowdon-26] [--keep] [--session <name>]

Every ask is the call Pea sends: op space.query with the document key and one question, nothing else. The run it checks is the
longest level duct in the model, at its own size, with the duct itself left out so it cannot block itself.
  now       the answer says asOf now, and a sweep down the duct's own centreline with nothing left out names that duct. A script
            then reads each named element from Revit by UniqueId: the second path.
  moved     a box is built across the run. The same ask now names the box, on a later model revision, without anyone asking
            for a fresh read. The box is deleted and the ask no longer names it.
  unloaded  with a link unloaded the ask is a gap whose reason says to reload it. The drive does what the reason says
            (RevitLinkType.Load) and the ask answers again. A model with no link prints UNPROVEN for this state.
  around    what is around the run (census), floor to ceiling there (probe) and the plan cut at its height (slice), which
            the drive draws and publishes as a Page the way Pea does: the PNG that comes back is the picture of the answer.
  closed    the model is closed. The same ask answers from the newest capture kept, says asOf last-capture and the time
            it was read, and gives the verdict the last live ask gave.
ANSWER lines carry what each state returned.
"""
import argparse, json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive, ticks_to_utc_iso

FIND = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var ducts = new FilteredElementCollector(doc).OfClass(typeof(Duct)).Cast<Duct>()
    .Where(d => d.Location is LocationCurve c && c.Curve is Line l && l.Length > 6 && Math.Abs(l.Direction.Z) < 0.01)
    .OrderByDescending(d => ((LocationCurve)d.Location).Curve.Length).ToList();
var duct = ducts.First();
var line = (Line)((LocationCurve)duct.Location).Curve;
var a = line.Evaluate(0.25, true); var b = line.Evaluate(0.75, true);
double size(BuiltInParameter p) => duct.get_Parameter(p)?.AsDouble() ?? 0;
var round = size(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM);
Result(new { uniqueId = duct.UniqueId, elementId = duct.Id.Value, levelDucts = ducts.Count,
    from = new[] { a.X, a.Y, a.Z }, to = new[] { b.X, b.Y, b.Z },
    widthFt = round > 0 ? round : size(BuiltInParameter.RBS_CURVE_WIDTH_PARAM),
    heightFt = round > 0 ? round : size(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM),
    links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>()
        .Select(t => new { name = t.Name, status = t.GetLinkedFileStatus().ToString(), nested = t.IsNestedLink }).ToArray() });"""

NAMED = """using Autodesk.Revit.DB;
Result(Arg<string[]>("uniqueIds").Select(id => doc.GetElement(id)).Select(e => e is null ? null : new {
    uniqueId = e.UniqueId, elementId = e.Id.Value, category = e.Category?.Name, type = e.GetType().Name }).ToArray());"""

BUILD_BOX = """using Autodesk.Revit.DB;
var at = Arg<double[]>("at"); var half = Arg<double>("halfFt");
var low = new XYZ(at[0] - half, at[1] - half, at[2] - half);
var loop = CurveLoop.Create(new Curve[] {
    Line.CreateBound(low, low + new XYZ(2 * half, 0, 0)), Line.CreateBound(low + new XYZ(2 * half, 0, 0), low + new XYZ(2 * half, 2 * half, 0)),
    Line.CreateBound(low + new XYZ(2 * half, 2 * half, 0), low + new XYZ(0, 2 * half, 0)), Line.CreateBound(low + new XYZ(0, 2 * half, 0), low) });
var solid = GeometryCreationUtilities.CreateExtrusionGeometry(new[] { loop }, XYZ.BasisZ, 2 * half);
string uniqueId = "";
Transact("Drive: a box across the run", () => {
    var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
    shape.SetShape(new GeometryObject[] { solid });
    uniqueId = shape.UniqueId;
});
Result(new { uniqueId });"""

DELETE = """using Autodesk.Revit.DB;
Transact("Drive: take the box away", () => { doc.Delete(doc.GetElement(Arg<string>("uniqueId")).Id); });
Result(doc.GetElement(Arg<string>("uniqueId")) is null);"""

LINKS = """using Autodesk.Revit.DB;
var types = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>().Where(t => !t.IsNestedLink).ToList();
var did = new List<object>();
foreach (var type in types) {
    var was = type.GetLinkedFileStatus().ToString();
    string said = "left";
    try {
        if (Arg<string>("do") == "unload" && was == "Loaded" && did.Count == 0) { type.Unload(null); said = "unloaded"; }
        else if (Arg<string>("do") == "load" && was != "Loaded") { said = type.Load().LoadResult.ToString(); }
        else continue;
    } catch (Exception failure) { said = "failed: " + failure.Message; }
    did.Add(new { name = type.Name, was, said, now = type.GetLinkedFileStatus().ToString() });
}
Result(did.ToArray());"""

DROP_LINKS = """using Autodesk.Revit.DB;
var gone = new List<string>();
Transact("Drive: remove links whose file is not on this computer", () => {
    foreach (var type in new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>()
        .Where(t => !t.IsNestedLink && t.GetLinkedFileStatus() != LinkedFileStatus.Loaded).ToList()) { gone.Add(type.Name); doc.Delete(type.Id); }
});
Result(gone.ToArray());"""

parser = argparse.ArgumentParser()
parser.add_argument("--model", default="snowdon-26")
args, _ = parser.parse_known_args()


def say(what, value):
    print(f"ANSWER {what}", json.dumps(value, ensure_ascii=False), flush=True)


def plan_svg(pieces, run, box):
    xs = [p[i] for p in pieces for i in range(0, len(p) - 1, 2)] + [run[0][0], run[1][0]]
    ys = [p[i] for p in pieces for i in range(1, len(p), 2)] + [run[0][1], run[1][1]]
    left, top, wide, tall = min(xs) - 1, min(ys) - 1, max(xs) - min(xs) + 2, max(ys) - min(ys) + 2
    lines = "".join(f'<polygon points="{" ".join(f"{p[i]:.2f},{2 * top + tall - p[i + 1]:.2f}" for i in range(0, len(p) - 1, 2))}"/>' for p in pieces)
    flip = lambda y: 2 * top + tall - y
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{left:.2f} {top:.2f} {wide:.2f} {tall:.2f}" width="1200">'
            f'<rect x="{left:.2f}" y="{top:.2f}" width="{wide:.2f}" height="{tall:.2f}" fill="white"/>'
            f'<g fill="#9aa4b1" stroke="#555" stroke-width="0.03">{lines}</g>'
            f'<line x1="{run[0][0]:.2f}" y1="{flip(run[0][1]):.2f}" x2="{run[1][0]:.2f}" y2="{flip(run[1][1]):.2f}" stroke="#1f6feb" stroke-width="0.2"/>'
            f'<rect x="{box[0]:.2f}" y="{flip(box[4]):.2f}" width="{box[3] - box[0]:.2f}" height="{box[4] - box[1]:.2f}" fill="#d1242f" fill-opacity="0.5" stroke="#d1242f" stroke-width="0.08"/></svg>')


with Drive("space-asks") as d:
    d.command("build the Space runner the Host asks", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "-c", "Release", "-v", "q", limit=600)
    d.setup("--year", "2026", "--model", f"{args.model}=A.rvt")
    doc = d.document()
    found = d.script("the longest level duct", FIND, doc)
    say("the run", found)
    start, end = found["from"], found["to"]
    pad = 4
    region = {"kind": "box", "box": [min(start[i], end[i]) - pad for i in range(3)] + [max(start[i], end[i]) + pad for i in range(3)]}
    itself = {"documentKey": doc["key"], "placement": {"hostDocumentKey": doc["key"], "linkUniqueId": None}, "subjectUniqueId": found["uniqueId"]}
    run = {"region": region, "polyline": [start, end], "widthFt": found["widthFt"], "heightFt": found["heightFt"], "clearanceFt": 0}
    fit = {"kind": "sweep", "sweep": run | {"filter": {"exclusions": [itself]}}}

    def ask(name, question, limit=900):
        got = d.read(name, "space.query", {"documentKey": doc["key"], "question": question}, doc=doc, limit=limit)
        answer = got.get("answer") or {}
        say(name, {"status": got["status"], "asOf": got["asOf"], "gap": got.get("gap") and {k: got["gap"].get(k) for k in ("kind", "reason")},
                   "observedAt": (got.get("provenance") or {}).get("observedAt"), "revision": ((got.get("provenance") or {}).get("basis") or {}).get("revision"),
                   "verdict": answer.get("verdict"), "minClearanceFt": answer.get("minClearanceFt"),
                   "names": [f"{o['handle']['category']} {o['handle']['elementId']}" for o in answer.get("obstructions", [])][:12]})
        return got

    def named(got):
        return {o["handle"]["uniqueId"] for o in (got.get("answer") or {}).get("obstructions", [])}

    first = ask("first ask, as the model was opened", fit)
    was_unloaded = first["status"] == "gap" and first["gap"]["kind"] == "unloaded-source"
    if was_unloaded:
        d.check("the gap says to reload the link", "Reload the link" in first["gap"]["reason"], first["gap"])
        say("doing what the gap says", d.script("load every link that is not loaded", LINKS, doc, input={"do": "load"}))
        say("links whose file is not on this computer, removed from the copy", d.script("remove links that cannot load", DROP_LINKS, doc))
        first = ask("the ask after the links were dealt with", fit)
    d.check("now: answered against the open model", (first["status"], first["asOf"]) == ("answered", "now"), first.get("gap"))

    whole = ask("the duct's own centreline, nothing left out", {"kind": "sweep", "sweep": run})
    d.check("it is blocked, and names the duct", whole["answer"]["verdict"] == "full-blocked" and found["uniqueId"] in named(whole),
            {"verdict": whole["answer"]["verdict"], "named": len(named(whole))})
    hosted = [o["handle"]["uniqueId"] for o in whole["answer"]["obstructions"] if o["handle"].get("linkInstanceId") is None][:20]
    read_back = d.script("read the named elements from Revit", NAMED, doc, input={"uniqueIds": hosted})
    say("Revit says the named elements are", read_back)
    d.check("every named element exists in Revit, and one is the duct", all(read_back) and any(e["elementId"] == found["elementId"] and e["category"] == "Ducts" for e in read_back), read_back)

    again = ask("the same ask again", fit)
    d.check("the second ask reads nothing new", again["provenance"]["observationIds"] == first["provenance"]["observationIds"],
            {"first": first["provenance"]["observationIds"], "again": again["provenance"]["observationIds"]})

    middle = [(start[i] + end[i]) / 2 for i in range(3)]
    half = max(found["widthFt"], found["heightFt"]) / 2 + 0.5
    box = d.script("build a box across the run", BUILD_BOX, doc, input={"at": middle, "halfFt": half})["uniqueId"]
    moved = ask("the same ask after the model moved", fit)
    d.check("moved: answered now, on a later revision, and it names the new box",
            moved["asOf"] == "now" and moved["provenance"]["basis"]["revision"] > first["provenance"]["basis"]["revision"]
            and moved["answer"]["verdict"] == "full-blocked" and box in named(moved),
            {"asOf": moved["asOf"], "revisions": [first["provenance"]["basis"]["revision"], moved["provenance"]["basis"]["revision"]], "namesBox": box in named(moved)})
    d.check("Revit says the box is there", d.script("read the box from Revit", NAMED, doc, input={"uniqueIds": [box]})[0]["category"] == "Generic Models", d.last)

    cut = ask("the plan cut at the run's height", {"kind": "slice", "slice": {"region": region, "z0": middle[2] - 0.25, "z1": middle[2] + 0.25, "maxPieces": 4000}})
    pieces = [piece for element in cut["answer"]["elements"] for piece in element["pieces"]]
    picture = d.path("plan", ".svg")
    picture.write_text(plan_svg(pieces, [start, end], [middle[0] - half, middle[1] - half, middle[2] - half, middle[0] + half, middle[1] + half, middle[2] + half]), encoding="utf-8")
    say("the plan picture", {"path": str(picture), "elements": len(cut["answer"]["elements"]), "pieces": len(pieces), "truncated": cut["answer"].get("truncated")})
    d.check("the cut has lines to draw", len(pieces) > 0, cut["answer"].get("pieces"))
    page = d.act("publish the plan as a Page, as Pea does", "page.publish", {"kind": "page", "slug": f"space-plan-{d.tag}".strip("-").lower(), "title": "What is in the way of the run",
                 "html": f"<!doctype html><html><body style='margin:0'>{picture.read_text(encoding='utf-8')}</body></html>"}, {"kind": "host"})["result"]
    png = Path(page.get("capturePath") or "missing")
    say("the picture Pea would show", {k: page.get(k) for k in ("capturePath", "captureError", "width", "height", "openPath")} | {"bytes": png.stat().st_size if png.is_file() else 0})
    d.check("the answer came back as an image", png.is_file() and png.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" and png.stat().st_size > 5000, page)
    shutil.copyfile(png, d.path("plan", ".png"))

    d.check("the box is gone from Revit", d.script("delete the box", DELETE, doc, input={"uniqueId": box}), d.last)
    back = ask("the same ask after the box was deleted", fit)
    d.check("it no longer names the box, and names what it named at first", box not in named(back) and named(back) == named(first),
            {"first": sorted(named(first))[:8], "back": sorted(named(back))[:8]})

    links = d.script("unload one loaded link", LINKS, doc, input={"do": "unload"})
    say("unloaded", links)
    if any(row["said"] == "unloaded" for row in links):
        gap = ask("the same ask with a link unloaded", fit)
        d.check("unloaded: a gap that says to reload the link", gap["status"] == "gap" and gap["gap"]["kind"] == "unloaded-source" and "Reload the link" in gap["gap"]["reason"], gap.get("gap"))
        say("reloaded", d.script("do what the gap says", LINKS, doc, input={"do": "load"}))
        healed = ask("the same ask after the reload", fit)
        d.check("after the reload it answers again", healed["status"] == "answered", healed.get("gap"))
        back = healed
    elif not was_unloaded:
        print("UNPROVEN unloaded link: this model has no loaded Revit link to unload", flush=True)

    census = ask("what is around the run", {"kind": "census", "census": {"box": region["box"]}})
    say("around the run", sorted(({"source": b["source"], "category": b["category"], "elements": b["elements"]} for b in census["answer"]["buckets"]), key=lambda b: -b["elements"])[:15])
    d.check("the census counts the host's ducts", any(b["category"] == "Ducts" and b["source"] == "Host" for b in census["answer"]["buckets"]), len(census["answer"]["buckets"]))
    heights = ask("floor to ceiling at the run", {"kind": "probe", "probe": {"region": region, "at": [middle[0], middle[1], middle[2] - found["heightFt"] / 2 - 0.5], "purpose": "RoomHeights"}})
    say("floor to ceiling", heights.get("answer") and {side: heights["answer"].get(side) and {"z": heights["answer"][side]["z"], "category": heights["answer"][side]["handle"]["category"]} for side in ("floor", "ceiling")})

    session = d.active_session_id()
    status = d.sdk("this Revit", "session", "status", "--launch", session)
    process = (status.get("session") or status).get("process") or {}
    began = process.get("processStartUtc") or ticks_to_utc_iso(process["startTimeUtcTicks"])
    d.act("close the model", "instances.close", {"session": {"selection": {"id": session}, "process": {
        "pid": process.get("pid"), "processStartUtc": began, "executable": process.get("executable") or process.get("executablePath") or "Revit.exe"}},
        "document": {k: doc[k] for k in ("key", "fence")}, "unsaved": "discard"}, doc)
    closed = d.http("the same ask with the model closed", "POST", "/call", {"key": "space.query", "request": {"documentKey": doc["key"], "question": fit}})
    say("closed", {"status": closed["status"], "asOf": closed["asOf"], "observedAt": (closed.get("provenance") or {}).get("observedAt"),
                   "verdict": (closed.get("answer") or {}).get("verdict"), "gap": closed.get("gap")})
    d.check("closed: the last capture answers, dated, with the last live verdict",
            (closed["status"], closed["asOf"]) == ("answered", "last-capture") and closed["provenance"]["observedAt"] == back["provenance"]["observedAt"]
            and closed["answer"]["verdict"] == back["answer"]["verdict"] and named(closed) == named(back),
            {"closed": [closed["status"], closed["asOf"], (closed.get("provenance") or {}).get("observedAt")], "live": back["provenance"]["observedAt"]})
