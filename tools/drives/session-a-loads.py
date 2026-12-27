"""Read a real load report on Windows: through the script, through loads.report, and through an edit and back.

    python tools/drives/session-a-loads.py <report> [<another report>]

No Revit: only a Host and the 32-bit Jet driver. The report is copied into the run; the original is only read.
The edit round trip needs an .r10, so an .rh9 skips it.
A repeated read is answered from memory, so another report shows that the reader itself still works after a refusal.
"""
import hashlib, json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

with Drive("loads") as d:
    d.setup("--host-only")
    source = Path(sys.argv[1])
    work = d.root / "loads"
    work.mkdir(exist_ok=True)
    report = Path(shutil.copy(source, work / f"report{source.suffix}"))
    sha = hashlib.sha256(report.read_bytes()).hexdigest()

    d.command("build the report tool", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Debug.R25", "-v", "q")
    extracted = work / "extract.json"
    d.command("extract through the script", "node", "ts/apps/host/scripts/extract-rhvac.ts", "--path", report, "--output", extracted)
    rooms = {room["identifier"] for room in json.loads(extracted.read_text(encoding="utf-8"))["rooms"]}

    answer = d.read("loads.report", "loads.report", {"path": str(report)})
    d.check("the report cites the file by its hash", answer["source"]["sha256"].lower() == sha, answer["source"])
    reported = {room["identifier"] for room in answer["rooms"]}
    d.check("both reads give the same rooms", rooms and {str(r) for r in rooms} == {str(r) for r in reported},
            {"extract": len(rooms), "report": len(reported)})

    junk = work / "not-a-report.r10"
    junk.write_text("this is not a load report", encoding="utf-8")
    for name, path in {"missing": work / "absent.r10", "not a report": junk}.items():
        refused = d.request("POST", "/call", {"key": "loads.report", "request": {"path": str(path)}})
        d.check(f"a file that is {name} is refused with a reason", 400 <= refused["status"] < 500, refused)
        print(f"ANSWER {name}: HTTP {refused['status']} {json.dumps(refused['body'])[:500]}", flush=True)
    again = d.read("loads.report still answers after the refusals", "loads.report", {"path": str(report)})
    d.check("it gives the same answer", again == answer)
    for other in map(Path, sys.argv[2:]):
        read = d.read("a report not read before, after the refusals", "loads.report", {"path": str(shutil.copy(other, work / f"other{other.suffix}"))})
        d.check("it has rooms and its own hash", read["rooms"] and read["source"]["sha256"].lower() == hashlib.sha256(other.read_bytes()).hexdigest(), len(read["rooms"]))

    print(f"ANSWER rooms {len(rooms)}, seconds {json.dumps({s['name']: s.get('seconds') for s in d.steps[-12:]})}", flush=True)
    if source.suffix == ".r10":
        said = d.command("edit the report and read it back", "pwsh", "-NoProfile", "-File", "eval/rhvac/edit-check.ps1",
                         "-SourceR10", report, "-WorkDir", work)
        print(f"ANSWER {said.strip().splitlines()[-1]}", flush=True)
    d.check("the source is unchanged", hashlib.sha256(report.read_bytes()).hexdigest() == sha)
