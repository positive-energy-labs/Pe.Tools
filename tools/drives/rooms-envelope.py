"""Read rooms.envelope from quiet model copies whose links are local copies too, and record time and memory.

    python tools/drives/rooms-envelope.py <jobs.json> <alias>...

jobs.json holds real paths, so keep it outside the repo:
{"standIn": a small .rvt, "folder": where the copies go, "year": "2026",
 "jobs": {alias: {"source": .rvt, "links": {part of the link's name: .rvt to copy}, "reads": {name: [plan view UniqueId]}}}}
The model opens detached with every workset closed, so no link loads by itself. Each copy named in "links" is then
placed, in memory, where the link of that name sits. A workshared model with no "links" is the building itself, so its
own worksets are opened again, except those holding a cloud link. A job may carry "rooms": {plan view UniqueId: {name: [[x, y]]}}, typed from the architect's plan,
for a model that has no usable rooms: they are drawn as filled regions, in memory. Writes <folder>/<name>.envelope.json per read: the answer, the time and Revit's memory.
"""
import json, shutil, sys, time; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

MEMORY = "var p = System.Diagnostics.Process.GetCurrentProcess(); Result(new { now = p.WorkingSet64 >> 20, peak = p.PeakWorkingSet64 >> 20 });"
CLOSE = "app.Application.Documents.Cast<Document>().First(d => !d.IsLinked && (Path.GetFileName(d.PathName) == Arg<string>(\"name\") || d.Title.StartsWith(Path.GetFileNameWithoutExtension(Arg<string>(\"name\"))))).Close(false); Result(true);"

with Drive("rooms-envelope", needs="windows") as d:
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    folder = Path(plan["folder"])
    folder.mkdir(parents=True, exist_ok=True)
    d.setup("--year", plan["year"], "--model", f"{plan['standIn']}=stand-in.rvt")
    stand_in = d.document("stand-in.rvt")
    for alias in sys.argv[2:]:
        job, copies = plan["jobs"][alias], []

        def quiet(source: str, name: str) -> str:
            copies.append(folder / name)
            shutil.copyfile(source, copies[-1])
            found = d.script(f"quiet {name}", Path("tools/load-geometry/quiet-copy.cs"), stand_in, input={"copy": str(copies[-1]), "links": {}})
            d.check(f"the links of {name} are known", found["workshared"] or found["references"] or job.get("linkless"), found)
            return str(copies[-1])

        links = {part: quiet(source, f"{alias}-link{i}.rvt") for i, (part, source) in enumerate(job.get("links", {}).items())}
        model = quiet(job["source"], f"{alias}.rvt")
        before = d.script("memory before", MEMORY, stand_in)
        opened = d.script(f"open {alias}", Path("tools/load-geometry/open-copy.cs"), stand_in, input={"copy": model, "links": links}, limit=1500)
        d.check("the named links loaded", len(opened["placed"]) >= len(links) and all(row["document"] and row["off"] < 1e-6 for row in opened["placed"]), opened)
        doc = d.document(f"{alias}.rvt")
        if "rooms" in job:
            d.script(f"draw rooms {alias}", Path("tools/load-geometry/draw-rooms.cs"), stand_in, input={"copy": model, "rooms": job["rooms"]})
        after_open = d.script("memory after open", MEMORY, stand_in)
        for name, views in job["reads"].items():
            seconds, answer = [], None
            for turn in ("first", "again"):
                started = time.monotonic()
                answer = d.read(f"envelope {name} {turn}", "rooms.envelope", {"views": views}, doc=doc, limit=1200)
                seconds.append(round(time.monotonic() - started, 1))
            (folder / f"{name}.envelope.json").write_text(json.dumps({
                "seconds": seconds, "memoryBeforeMb": before, "memoryAfterOpenMb": after_open,
                "memoryAfterMb": d.script(f"memory after {name}", MEMORY, stand_in), "opened": opened, "answer": answer}, indent=1), encoding="utf-8")
        d.script(f"close {alias}", CLOSE, stand_in, input={"name": f"{alias}.rvt"})
        for copy in copies:
            copy.unlink()
