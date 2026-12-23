"""Picture of one duct system, then again after its IFC link moves 1 ft in the session copy.

    python tools/drives/link-move.py <chadds.rvt>
"""
import shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

LINK = "a3643175-9ff5-4f73-baca-db291ec038b8-00906e89"
MOVE = """using Autodesk.Revit.DB;
var link = doc.GetElement((string)Input["link"]) as RevitLinkInstance ?? throw new System.InvalidOperationException("link not found");
var before = link.GetTotalTransform().Origin.X;
Transact("Move link", () => { link.Pinned = false; ElementTransformUtils.MoveElement(doc, link.Id, new XYZ(1, 0, 0)); });
Result(new { moved = link.GetTotalTransform().Origin.X - before });
"""

with Drive("link-move") as d:
    d.command("space runner", "dotnet", "build", "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "-c", "Release")
    d.setup("--web", "--year", "2025", "--all-addins", "--model", sys.argv[1])
    doc = d.document()
    target = d.keep("target", {"kind": "document", "key": doc["key"]})

    def picture(name):
        d.command(f"picture {name}", "node", "tools/space-proof/picture.ts", "journey", d.origin, target, "SA 7",
                  d.evidence / name, "EX 7", "overview,detailed", env={"PICTURE_PHASES": "1"}, limit=900)
        with d.step(f"copy store {name}"):
            [database] = (Path(acceptance.load(d.run)["home"]) / ".local-state").rglob("pe.db")
            shutil.copytree(database.parent, d.evidence / f"store-{name}", ignore=shutil.ignore_patterns("*.lock", "pe.db-shm"))

    picture("before")
    moved = d.script("move link", MOVE, doc, input={"link": LINK})
    d.check("the link moved 1 ft", abs(moved["moved"] - 1) < 1e-6, moved)
    picture("after")
