"""List what each model copy links to and where its drawn regions are, with every outside link switched off first.

    python tools/drives/load-geometry-look.py <jobs.json> [alias...]

jobs.json holds real paths, so keep it outside the repo:
{"standIn": a small .rvt, "folder": where the copies go, "year": "2026", "jobs": {alias: {"source": .rvt, "look": false to only list its links}}}
Revit does not list cloud and IFC links in a closed file, so a file that lists nothing is refused until a job says "linkless": true.
Say it only after searching the file itself for .rvt, .ifc and .dwg names.
"""
import json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

with Drive("load-geometry-look", needs="windows") as d:
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    folder = Path(plan["folder"])
    folder.mkdir(parents=True, exist_ok=True)
    d.setup("--year", plan["year"], "--model", f"{plan['standIn']}=stand-in.rvt")
    doc = d.document("stand-in.rvt")
    for alias in sys.argv[2:] or plan["jobs"]:
        copy = folder / f"{alias}.rvt"
        shutil.copyfile(plan["jobs"][alias]["source"], copy)
        quiet = d.script(f"quiet {alias}", Path("tools/load-geometry/quiet-copy.cs"), doc, input={"copy": str(copy), "links": {}})
        for row in quiet["references"]:
            row["exists"] = Path(row["was"]).exists()
            row["bytes"] = Path(row["was"]).stat().st_size if row["exists"] else None
        look = None
        if plan["jobs"][alias].get("look", True):
            d.check(f"the links of {alias} are known", quiet["workshared"] or quiet["references"] or plan["jobs"][alias].get("linkless"), quiet)
            look = d.script(f"look {alias}", Path("tools/load-geometry/look.cs"), doc, input={"copy": str(copy)}, limit=1500)
        (folder / f"{alias}.look.json").write_text(json.dumps({"quiet": quiet, "look": look}, indent=1), encoding="utf-8")
        copy.unlink()
