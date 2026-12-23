"""Read rooms.envelope from quiet model copies whose links are local copies too, and record time and memory.

    python tools/drives/rooms-envelope.py <jobs.json> <alias>...

jobs.json holds real paths, so keep it outside the repo:
{"standIn": a small .rvt, "folder": where the copies go, "year": "2025",
 "jobs": {alias: {"source": .rvt, "links": {part of the linked path: .rvt to copy}, "views": [plan view UniqueId]}}}
Writes <folder>/<alias>.envelope.json: the answer, the time and Revit's memory before and after.
"""
import json, shutil, sys, time; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

MEMORY = "var p = System.Diagnostics.Process.GetCurrentProcess(); Result(new { now = p.WorkingSet64 >> 20, peak = p.PeakWorkingSet64 >> 20 });"

with Drive("rooms-envelope") as d:
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    folder = Path(plan["folder"])
    folder.mkdir(parents=True, exist_ok=True)
    d.setup("--year", plan["year"], *(["--all-addins"] if plan["year"] == "2025" else []), "--model", f"{plan['standIn']}=stand-in.rvt")
    stand_in, session = d.document("stand-in.rvt"), f"acc-{d.run}"
    for alias in sys.argv[2:]:
        job, copies = plan["jobs"][alias], []

        def quiet(source: str, name: str, links: dict) -> Path:
            copies.append(folder / name)
            shutil.copyfile(source, copies[-1])
            d.script(f"quiet {name}", Path("tools/load-geometry/quiet-copy.cs"), stand_in, input={"copy": str(copies[-1]), "links": links})
            return copies[-1]

        links = {part: str(quiet(source, f"{alias}-link{i}.rvt", {})) for i, (part, source) in enumerate(job["links"].items())}
        model = quiet(job["source"], f"{alias}.rvt", links)
        d.sdk(f"open {alias}", "doc", "open", str(model), "--id", session, "--year", plan["year"], "--links", "allow",
              *acceptance.detach(str(model)), "--window", "headless", limit=1200)
        doc = d.document(model.name)
        before, started = d.script("memory before", MEMORY, doc), time.monotonic()
        answer = d.read(f"envelope {alias}", "rooms.envelope", {"views": job["views"]}, doc=doc, limit=1200)
        seconds = round(time.monotonic() - started, 1)
        again = time.monotonic()
        d.read(f"envelope {alias} again", "rooms.envelope", {"views": job["views"]}, doc=doc, limit=1200)
        (folder / f"{alias}.envelope.json").write_text(json.dumps({
            "seconds": seconds, "secondsAgain": round(time.monotonic() - again, 1), "memoryBeforeMb": before,
            "memoryAfterMb": d.script("memory after", MEMORY, doc), "answer": answer}, indent=1), encoding="utf-8")
        d.sdk(f"close {alias}", "doc", "close", "--id", session, "--doc", doc["openId"], "--unsaved", "discard")
        for copy in copies:
            copy.unlink()
