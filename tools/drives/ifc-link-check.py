"""Can a model's IFC link be switched off while the file is closed? Never opens the model. It ends PASS only if the answer is yes.

    python tools/drives/ifc-link-check.py <model alias> <private folder for the listings> [--session <name>]

The folder that holds the IFC is listed before and after, by name, size and time, and any difference fails the drive. That shows
writes, not reads. The link paths come from links-<alias>.json in the private folder, which session-batch.py --links writes. The
listings and the run's evidence hold real names: keep both on the PC.
"""
import json, os, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive


def listing(folder: Path) -> dict:
    def unreadable(error):
        raise error
    return {os.path.relpath(path, folder): [(found := os.stat(path)).st_size, found.st_mtime_ns]
            for root, folders, files in os.walk(folder, onerror=unreadable) for path in (os.path.join(root, name) for name in folders + files)}


with Drive("ifc-link-check", needs="windows") as d:
    alias, private = sys.argv[1], Path(sys.argv[2])
    links = json.loads((private / f"links-{alias}.json").read_text(encoding="utf-8"))["links"]
    folders = {Path(link).parent for link in links if link.lower().endswith(".ifc") and Path(link).is_file()}
    d.check("one folder holds the IFC", len(folders) == 1, len(folders))
    folder = folders.pop()
    before = listing(folder)
    (private / "ifc-folder-before.json").write_text(json.dumps(before, indent=1), encoding="utf-8")
    d.check("the folder that holds the IFC is listed", any(name.lower().endswith(".ifc") for name in before), len(before))
    d.setup("--web", "--model", "snowdon-26=A.rvt")
    copy = d.root / "docs" / f"{d.tag}closed.rvt"
    shutil.copyfile(acceptance.pick_models(["--model", alias], "2026")[0][0], copy)
    d.check("the copy is not workshared", not acceptance.detach(copy) and acceptance.model_header(copy, "Worksharing"))
    quiet = d.script("switch every listed link off, file closed", Path("tools/load-geometry/quiet-copy.cs"), d.document("A.rvt"),
                     input={"copy": str(copy), "links": {}})
    after = listing(folder)
    (private / "ifc-folder-after.json").write_text(json.dumps(after, indent=1), encoding="utf-8")
    d.check("nothing changed in that folder", before == after,
            {"before": len(before), "after": len(after), "changed": sum(before.get(name) != after.get(name) for name in before | after)})
    ifc = [row for row in quiet["references"] if ".ifc" in row["was"].lower()]
    d.check("Revit lists the IFC link in the closed file", ifc, {"listed": len(quiet["references"]), "ifc": len(ifc)})
