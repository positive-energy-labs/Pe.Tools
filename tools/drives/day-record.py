"""Does this computer's record of the day name what ran, what was saved and what was synchronized, and do its ids open the next door?

    python tools/drives/day-record.py

A central made from Revit's own template and one local of it, both in the run's folder. In the local: read its history before any sync, run one script,
save, synchronize, edit and synchronize again. Then the day (shell.activity) and the model's history (shell.timeline) are read back and checked
against the action's own receipt and against op:document.sync.compare. A dev run has no tray, so the day must also say that no window was recorded.
"""
import json, sys, time; sys.path.insert(0, "tools")

from drive import Drive, ticks_to_utc_iso

BOX = """using Autodesk.Revit.DB;
var at = double.Parse(Arg<string>("at"), System.Globalization.CultureInfo.InvariantCulture);
var points = new[] { new XYZ(at, 0, 0), new XYZ(at + 1, 0, 0), new XYZ(at + 1, 1, 0), new XYZ(at, 1, 0) };
var loop = CurveLoop.Create(Enumerable.Range(0, 4).Select(i => (Curve)Line.CreateBound(points[i], points[(i + 1) % 4])).ToList());
Transact("Drive: new box", () => {
    var box = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
    box.SetShape(new GeometryObject[] { GeometryCreationUtilities.CreateExtrusionGeometry(new[] { loop }, XYZ.BasisZ, 1) });
});
Result(new { modified = doc.IsModified });"""
UNKNOWN_ID = "No sync occurrence with this ID"


def answer(what, value):
    print(f"ANSWER {what} {json.dumps(value)}", flush=True)


with Drive("day-record", needs="windows") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    folder = d.root / "docs" / f"{d.tag}day"
    folder.mkdir()
    central, file = folder / f"day{len(d.steps)}.rvt", folder / f"day{len(d.steps)}-local.rvt"
    d.template_central(central, file)
    d.open_model("open the local", file)
    local, began = d.document(file.name), int(time.time() * 1000)

    def value(name, read, args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": args})["value"]

    def day(name, **more):
        rows, args = [], {"fromMs": began, "toMs": int(time.time() * 1000) + 1, **more}
        while True:
            page = value(name, "shell.activity", args)
            rows += page["rows"]
            if not page["next"]:
                return rows, page
            args = args | {"after": page["next"]}

    def history(name):
        return value(name, "shell.timeline", {"document": local["key"]})

    def save(name, to):
        session = d.active_session_id()
        status = d.sdk("this Revit", "session", "status", "--launch", session)
        process = (status.get("session") or status)["process"]
        started = process.get("processStartUtc") or ticks_to_utc_iso(process["startTimeUtcTicks"])
        d.act(name, "instances.save", {
            "session": {"selection": {"id": session}, "process": {
                "pid": process["pid"], "processStartUtc": started,
                "executable": process.get("executable") or process.get("executablePath") or "Revit.exe"}},
            "document": {k: local[k] for k in ("key", "fence")}, "to": to}, local)

    before = history("the model's history before any sync")
    d.check("it says there is no sync history yet", "No sync history yet" in (before["syncGap"] or ""), before["syncGap"])

    d.script("add a box", BOX, local, input={"at": "0"})
    save("save the local", {"kind": "self"})
    save("synchronize", {"kind": "central"})
    d.script("add a second box", BOX, local, input={"at": "5"})
    save("synchronize again", {"kind": "central"})

    kinds = ["action", "save", "sync"]
    def both_syncs():
        body = {"read": "shell.activity", "args": {"fromMs": began, "toMs": int(time.time() * 1000) + 1, "sources": ["sync"]}}
        found = [row for row in d.request("POST", "/pe/reads/value", body)["body"].get("value", {}).get("rows", []) if row["document"] == local["key"]]
        return found if len(found) == 2 else None

    synced = d.until("the day holds both syncs", both_syncs, 120)
    rows, page = day("the day, three kinds", sources=kinds)
    answer("rows", [[row["source"], row.get("key"), row.get("label"), row.get("state") or row.get("status")] for row in rows])
    d.check("only the kinds asked for", {row["source"] for row in rows} == set(kinds), sorted({row["source"] for row in rows}))
    ran = [row for row in rows if row["source"] == "action" and row["key"] == "scripting.execute" and row["state"] == "succeeded"
           and row["document"] == local["key"]]
    d.check("the day names both scripts", len(ran) == 2 and all((row["label"] or "").endswith(".cs") for row in ran), ran)
    d.check("the day names the saving command", any(row["source"] == "action" and row["key"] == "instances.save" for row in rows))
    d.check("the day has the save", any(row["source"] == "save" and row["document"] == local["key"] for row in rows))
    d.check("both syncs succeeded", {row["status"] for row in synced} == {"succeeded"}, synced)

    receipt = d.http("the action's own receipt", "GET", f"/actions?id={ran[0]['id']}")[0]
    d.check("the receipt agrees with the day", (receipt["id"], receipt["key"], receipt["state"], receipt["input"]["sourceName"]) ==
            (ran[0]["id"], ran[0]["key"], ran[0]["state"], ran[0]["label"]), {"day": ran[0], "receipt": receipt["key"]})

    after = history("the model's history after two syncs")
    ids = [event["target"]["id"] for event in after["events"] if event["kind"] == "document-sync"]
    answer("history", [[event["kind"], event["label"]] for event in after["events"]])
    d.check("the history has the same two syncs", ids == [row["id"] for row in synced] and after["syncGap"] is None, {"history": ids, "day": synced})
    compared = d.read("compare the two syncs", "document.sync.compare", {"before": ids[0], "after": ids[1]})
    answer("compare", {k: compared[k] for k in ("status", "arrived", "departed", "moved", "unchanged", "gaps")})
    d.check("compare knows both ids", not any(UNKNOWN_ID in gap["reason"] for gap in compared["gaps"]), compared["gaps"])

    whole, page = day("the whole day")
    seen = [row for row in whole if row["source"] == "attention"]
    answer("coverage", page["coverage"])
    d.check("without a tray no window is claimed", all(row["event"]["kind"] == "unknown" for row in seen)
            and page["coverage"]["trayCutoffMs"] == page["asOfMs"] and page["coverage"]["foregroundMs"] == 0, page["coverage"])
