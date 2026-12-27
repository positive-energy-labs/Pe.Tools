"""Read a real load report from the project's shared copy, which is named only by its SHA-256, as a second PC would. Windows, no Revit.

    python tools/drives/shared-report.py <load report> [<another report>]

The Host caches a report by its hash, so the shared copy is the first thing this new Host reads: a report it had already opened by
its own name would be answered from the cache, and the reader would never see the nameless file. The original is only read.
"""
import hashlib, json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

with Drive("shared-report") as d:
    d.setup("--host-only")
    d.check("this Host has read nothing yet", not d.reused, "tear the left-open run down first: python tools/acceptance.py teardown <run>")
    d.command("build the report reader", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Debug.R25", "-v", "q")
    blobs = d.root / "shared" / ".pe" / "blobs"
    blobs.mkdir(parents=True)
    for number, source in enumerate(map(Path, sys.argv[1:]), 1):
        sha = hashlib.sha256(source.read_bytes()).hexdigest()
        shared = Path(shutil.copy(source, blobs / sha))
        read = d.read(f"read shared copy {number}", "loads.report", {"path": str(shared)}, limit=600)
        d.check(f"copy {number} is cited by its hash", read["source"]["sha256"] == sha, read["source"])
        named, extracted = Path(shutil.copy(source, d.root / f"named-{number}{source.suffix}")), d.root / f"extract-{number}.json"
        d.command(f"read the named file {number} without the Host", "node", "ts/apps/host/scripts/extract-rhvac.ts", "--path", named, "--output", extracted)
        rooms = lambda rows: sorted(str(room["identifier"]) for room in rows)
        here, there = rooms(read["rooms"]), rooms(json.loads(extracted.read_text(encoding="utf-8"))["rooms"])
        d.check(f"copy {number} has every room of the named file", here and here == there, {"shared copy": len(here), "named file": len(there)})
        print(f"  {len(here)} rooms, {len(read['systems'])} systems read from the nameless copy")
    d.check("a report was given", sys.argv[1:])
