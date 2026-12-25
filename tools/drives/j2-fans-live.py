"""Journey J2 through the Fans page, for a person to watch: Pea stages a fan's flow, a person accepts it and writes it to Revit,
one value goes back, and one that was changed by hand in Revit is refused with both values.

    python tools/drives/j2-fans-live.py --rehearse --keep  no waiting, and the page stays hidden
    python tools/drives/j2-fans-live.py --keep             Revit on the left half of the screen, the page on the right

The model is a copy of the sample, prepared by `j2-demo-model.cs`: no model we have carries airflows on a fan that can be written.
`--on <title>` uses that model of the open Revit instead of the copy setup made.
`--unit <mark>` picks another unit that can be written (HRU109B, HRU108A, HRU108B). Take a fresh one after a rehearsal, whose values stay in Put back.
`--cues` goes by itself for a person at the machine: a cue window says what happens now, the person changes the value by hand, and the page
stays open until the file `live/go-close`.
`--bare-ask` gives Pea only the terminal's element number: no page, no document and no fan.
Both share one visible Revit. Without `--rehearse` it waits before every step for the file `live/go-<step>` in the run's folder, with no time limit. The steps are printed.
Someone may change the value in Revit themselves before `go-refuse`; if nobody did, the drive does it.
"""
import ctypes, json, subprocess, sys, threading, time, uuid; sys.path.insert(0, "tools")
from ctypes import wintypes
from pathlib import Path
from urllib.parse import quote

import acceptance
from drive import Drive, Failed

VISIBLE = "--rehearse" not in sys.argv
CUES = "--cues" in sys.argv
UNIT = next((sys.argv[at + 1] for at, arg in enumerate(sys.argv) if arg == "--unit"), "HRU200A")
READ = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var parameter = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(p => p.Id.Value == id);
"""
SET = READ + """using var edit = new Transaction(doc, "Hand edit");
edit.Start();
parameter.Set(parameter.HasValue ? parameter.AsDouble() * 1.25 : 1.0);
edit.Commit();
Result(new { raw = parameter.AsDouble(), shown = parameter.AsValueString() });
"""
ACTIVATE = """if (uidoc is null) app.OpenAndActivateDocument(doc.PathName);
Result(doc.PathName);
"""
SHOW = """using Autodesk.Revit.DB;
uidoc.RequestViewChange((View)doc.GetElement(Arg<string>("uniqueId")));
Result(true);
"""
SCREEN = """Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Name Dpi -Namespace Pe -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Pe.Dpi]::SetProcessDPIAware()
$at = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$picture = [System.Drawing.Bitmap]::new($at.Width, $at.Height)
[System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($at.Location, [System.Drawing.Point]::Empty, $at.Size)
$picture.Save($args[0])"""


def stack(pid):
    """Revit across the top third of the screen, the page across the rest, both above everything else, without taking the focus."""
    user = ctypes.windll.user32
    user.SetProcessDPIAware()
    revit, pages = [], []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(window, _):
        owner, box, title = wintypes.DWORD(), wintypes.RECT(), ctypes.create_unicode_buffer(300)
        user.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if user.IsWindowVisible(window):
            user.GetWindowTextW(window, title, 300)
            user.GetWindowRect(window, ctypes.byref(box))
            if owner.value == pid:
                revit.append(((box.right - box.left) * (box.bottom - box.top), window))
            elif title.value == "Positive Energy / Fans - Google Chrome":
                pages.append(window)
        return True

    user.EnumWindows(each, 0)
    area = wintypes.RECT()
    user.SystemParametersInfoW(0x0030, 0, ctypes.byref(area), 0)
    width, top = area.right - area.left, (area.bottom - area.top) * 35 // 100
    places = [(max(revit)[1], area.top, top)] + [(page, area.top + top, area.bottom - area.top - top) for page in pages]
    for window, y, height in places:
        user.ShowWindow(window, 4)
        for order in (-1, -2):  # topmost and back again is what lifts a window over others without the focus
            user.SetWindowPos(window, wintypes.HWND(order), area.left, y, width, height, 0x0010)
    return len(pages)


with Drive("j2-live", needs="windows") as d:
    title = next((sys.argv[at + 1] for at, arg in enumerate(sys.argv) if arg == "--on"), "A.rvt")
    setup = ["--year", "2026", "--model", "snowdon-26=A.rvt", "--foreground"]
    # Revit will not close its only model, so a clean copy would cost a new start. The open one is good enough to watch.
    if not d.reused or title == "A.rvt" and (d.unusable(setup) or d.opened()["args"] != setup):
        d.setup(*setup)
    d.serve_pages()
    doc = d.document(title)
    target, route = doc["key"], "/pe/route-state/fans"
    at = f"?target={quote(target, safe='')}"
    out = d.root / "live" / time.strftime("%H%M%S")
    out.mkdir(parents=True)

    def value(name, read, **args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]

    def stage(name, *patches):
        revision = d.http(f"{name}: revision", "GET", route + at)["revision"]
        d.http(name, "POST", f"{route}/apply{at}", {"expectedRevision": revision, "press": str(uuid.uuid4()), "label": name,
               "patches": [{"path": path, "value": to} for path, to in patches]})
        revision = d.http(f"{name}: new revision", "GET", route + at)["revision"]
        return {"work": {"key": {"binding": "document", "route": "fans", "target": target}, "revision": revision}}

    def parameter(name, source, at):
        return d.script(name, source, doc, input={"uniqueId": at["uniqueId"], "parameterId": str(at["parameterId"])})

    def calc(name):
        return value(name, "fans.calc-detail", mode="fan", unitId=fan["unitId"], portIndex=fan["portIndex"])

    prepare = Path(__file__).with_name("j2-demo-model.cs")
    d.script("give the terminals an airflow", prepare, doc, input={"watch": ""})
    fan = next(port for port in value("fan roster", "fans.roster")["rows"] if port["mark"] == UNIT)
    found = calc("the fan calculation")
    d.check("nothing blocks the fan", not found.get("blockers"), found.get("blockers"))
    end = found["paths"]["supply"]["paths"][0]["end"]["elementId"]
    terminal = d.script("the terminal at the end of the longest path", """Result(doc.GetElement(new Autodesk.Revit.DB.ElementId(long.Parse(Arg<string>("id")))).UniqueId);""",
                        doc, input={"id": str(end)})
    schedule = d.script("show the values in a schedule", prepare, doc, input={"watch": f"{fan['uniqueId']},{terminal}"})["schedule"]
    what = f"an airflow of 150 CFM at air terminal {end}, which fan {UNIT} serves"
    scope, cell = ["writeIntent", "edit"], ["flows", f"UniqueId:{terminal}", "edit"]
    held = lambda: (d.http("the airflow cell", "GET", route + at)["doc"]["flows"].get(cell[1]) or {}).get("edit") or {}
    waiting = not VISIBLE and held().get("by") == "pea" and not held().get("acceptedBy")  # a rehearsal takes up an edit Pea left staged
    old = [([segment, key, "edit"], None) for segment in ("flows", "componentDrops", "equipmentFlows")
           for key, held in (d.http("what is staged", "GET", route + at)["doc"].get(segment) or {}).items() if (held or {}).get("edit")]
    if not waiting:
        staged = stage("try the airflow", *old, (scope, {"value": {"walk": {"unitId": fan["unitId"], "portIndex": fan["portIndex"]}}}), (cell, {"value": 150}))
        time.sleep(5)  # a plan made right after a script's change was refused once as "changed during review" (2026-12-24)
        writes = d.act("what Write would change", "sheet.plan", staged, doc)["result"]["value"]["writes"]
        changes = [change["was"] for write in writes for change in write.get("changes") or [] if change.get("was")]
        print(f"  Write would change {[(was['elementLabel'], was['parameterName'], was['displayValue']) for was in changes]}", flush=True)
        d.check("Write would change two values that can go back", len(changes) >= 2 and all(was["hasValue"] for was in changes), writes)
        stage("clear the trial", (scope, None), (cell, None))

    if VISIBLE:
        d.script("bring the model to the front", ACTIVATE, doc)
        time.sleep(3)
        revit = acceptance.load(d.run)["revitPids"][0]
        print(f"  Revit shows {d.script('open the schedule in Revit', SHOW, doc, input={'uniqueId': schedule})}", flush=True)

    window = subprocess.Popen([sys.executable, str(Path(__file__).with_name("cue.py")), str(revit)], stdin=subprocess.PIPE, text=True,
                              encoding="utf-8") if CUES else None

    def cue(text, title="J2", limit=None, wait=0):
        if CUES:
            print(f"CUE {time.strftime('%H:%M:%S')} {title}: {text}", flush=True)
            window.stdin.write(json.dumps({"title": title, "text": text, "limit": limit}) + "\n")
            window.stdin.flush()
            time.sleep(wait)

    def picture(name):
        subprocess.run(["pwsh", "-NoProfile", "-Command", f"& {{ {SCREEN} }} '{out / (name + '-screen.png')}'"], timeout=60)

    cue("Getting ready. Hands off, please.", limit=120)
    said, lines = {}, []
    page = subprocess.Popen(["node", "--import", "jiti/register", "tests/e2e/fans-put-back-live.ts", d.origin, target, str(out),
                             "visible" if VISIBLE else "headless"], cwd=acceptance.CHECKOUT / "ts", stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")

    def listen():
        for line in page.stdout:
            lines.append(line)
            if line.startswith("DONE "):
                step = json.loads(line[5:])
                said[step["step"]] = step["said"]

    threading.Thread(target=listen, daemon=True).start()

    def walk(name, what, ask=None, limit=720):
        go = d.root / "live" / f"go-{name}"
        if VISIBLE and (name == "close" if CUES else name not in ("open", "close")):
            print(f"WAITING {go.name}: {what}", flush=True)
            while not go.exists():
                if page.poll() is not None:
                    d.check("the page is still open", False, "".join(lines)[-3000:])
                time.sleep(0.5)
            go.unlink()
        asked = ask() if callable(ask) else ask
        (out / f"{name}.part").write_text(json.dumps(asked or {}), encoding="utf-8")
        (out / f"{name}.part").rename(out / f"{name}.json")
        if name == "close":
            return page.wait(60)
        d.until(what, lambda: name in said or page.poll() is not None, limit)
        d.check(f"{what}: done", name in said, "".join(lines)[-3000:])
        if VISIBLE:
            time.sleep(1)
            picture(name)
        print(f"SAID {name}: {said[name]}", flush=True)
        return said[name]

    try:
        walk("open", "the Fans page shows the fan", {"uniqueId": fan["uniqueId"], "port": str(fan["portIndex"])})
        if VISIBLE:
            d.check("the page is on the screen", stack(revit) == 1)
        cue("Starting in 60 seconds. Minimize T3 Code and the remote desktop window, then hands off.", wait=60)
        if VISIBLE:
            stack(revit)
        cue("Pea is working, 2 to 3 minutes", limit=200)
        walk("pea", f"Pea stages {what}", {"message": "" if waiting else
             (f"Change the airflow of air terminal {end} to 150 CFM. " if "--bare-ask" in sys.argv else
              f"On the Fans page, stage {what}, so I can review it. ") +
             "Only stage it. Do not plan or write to Revit."})
        seen = held()
        d.check("the edit is Pea's and nobody accepted it", seen.get("by") == "pea" and seen["value"] == 150 and not seen.get("acceptedBy"), seen)
        cue("Accepting and writing now", limit=90, wait=4)
        walk("accept", "a person accepts Pea's value")
        seen = held()
        d.check("the edit is still Pea's and names who accepted it", seen.get("by") == "pea" and seen.get("acceptedBy") == "human", seen)
        walk("plan", "the page lists what Write will change")
        time.sleep(8 if CUES else 0)
        before = {(row["receipt"], row["value"]["wrote"]["parameterId"]) for row in d.act("written before", "fans.written", {}, doc)["result"]["values"]}
        walk("apply", "the values are written to Revit")
        rows = d.until("two values can go back", lambda: len(new := [
            row for row in d.act("what can go back", "fans.written", {}, doc)["result"]["values"]
            if (row["receipt"], row["value"]["wrote"]["parameterId"]) not in before]) >= 2 and new, 60)
        for row in rows:
            print(f"  {row['value']['wrote']['elementLabel']} {row['value']['wrote']['parameterName']}: "
                  f"{row['value']['was']['displayValue']} -> {row['value']['wrote']['displayValue']}", flush=True)
        kept, edited = (row["value"] for row in sorted(rows[:2], key=lambda row: row["value"]["wrote"]["parameterName"] == "PE_M_Grd_AirFlow"))
        button = lambda one: {"button": f"Put back {one['wrote']['elementLabel']} {one['wrote']['parameterName']}"}
        read = READ + "Result(new { raw = parameter.AsDouble(), shown = parameter.AsValueString() });"

        time.sleep(8 if CUES else 0)
        cue("Putting it back now", limit=60, wait=4)
        walk("back", f"{kept['wrote']['parameterName']} goes back to {kept['was']['displayValue']}", button(kept))
        d.check("Revit has the old value again", str(parameter("read it", read, kept["wrote"])["raw"]) == str(float(kept["was"]["rawValue"])), [d.last, kept])

        if CUES:
            time.sleep(6)
            wrote = float(edited["wrote"]["rawValue"])
            first = parameter("Revit holds what Pe wrote", read, edited["wrote"])
            d.check("Pe's value is in Revit before the hand change", first["raw"] == wrote, [first, edited])
            cue(f"Type 175 CFM for air terminal {edited['wrote']['elementLabel']} in the schedule, press Enter, then hands off.", "Your turn")
            while (typed := parameter("has it changed", read, edited["wrote"]))["raw"] == wrote:
                time.sleep(5)
            print(f"  By hand: {first['shown']} -> {typed['shown']}", flush=True)
            cue("Thank you. Hands off. Trying to put it back now", limit=60, wait=6)
            picture("hand")

        def by_hand():
            if parameter("read the other", read, edited["wrote"])["raw"] == float(edited["wrote"]["rawValue"]):
                parameter("change it by hand", SET, edited["wrote"])
                time.sleep(5)
            return button(edited)

        walk("refuse", f"{edited['wrote']['parameterName']} was changed by hand, so it stays", by_hand)
        now = parameter("read it after the refusal", read, edited["wrote"])
        d.check("the hand edit stayed", now["raw"] != float(edited["wrote"]["rawValue"]), [now, edited])
        cue("Done. Go back to T3 Code.", "Done")
        walk("close", "the page closes")
    except BaseException:
        cue("Something went wrong. Go back to T3 Code.", "Stopped", wait=30)
        raise
    finally:
        if page.poll() is None and not VISIBLE:
            page.kill()
