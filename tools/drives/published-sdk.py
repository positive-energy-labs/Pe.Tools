"""Does Pe run in Revit on the SDK this checkout pins, and does Settings list what a team decided in a project folder?

    python tools/drives/published-sdk.py <SDK version, optionally with +commit> [<shared Pe.Tools folder> <project folder> <words the list must show, separated by |>]...

Reads the SDK version from the pe-revit that answers and from the assemblies loaded in Revit, then makes one read of the model.
Each project folder is opened in Settings and must be left exactly as it was: names, sizes and times are compared.
Look at ev/folders-<n>.png and ev/folders-<n>.txt.
"""
import json, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

LOADED = """Result(System.AppDomain.CurrentDomain.GetAssemblies()
    .Where(a => a.GetName().Name!.StartsWith("PeSdk.PeTools_") || a.GetName().Name!.StartsWith("Pe.Revit.Public") || a.GetName().Name!.StartsWith("Pe.Revit.Contracts") || a.GetName().Name!.StartsWith("Pe.Revit.Runtime"))
    .Select(a => new { name = a.GetName().Name, version = a.GetCustomAttributes(typeof(System.Reflection.AssemblyInformationalVersionAttribute), false)
        .Cast<System.Reflection.AssemblyInformationalVersionAttribute>().Select(v => v.InformationalVersion).FirstOrDefault() }).ToArray());"""


def contents(folder: Path) -> dict:
    return {str(file.relative_to(folder)): (file.stat().st_size, file.stat().st_mtime_ns)
            for file in sorted(folder.rglob("*")) if file.is_file()}


with Drive("published-sdk") as d:
    wanted, checks = sys.argv[1], [sys.argv[at:at + 3] for at in range(2, len(sys.argv), 3)]
    d.setup("--web", "--year", "2026", "--model", "snowdon-26=A.rvt")
    version_info = d.sdk("the pe-revit that answers", "version")
    d.check("it is the pinned version", str(version_info.get("cliVersion") or "").startswith(wanted), version_info)
    doc = d.document()
    loaded = d.script("the SDK loaded in Revit", LOADED, doc)
    d.check("Revit runs the pinned version", bool(loaded) and all(str(one["version"]).startswith(wanted) for one in loaded), loaded)
    print("ANSWER", json.dumps({"cli": version_info, "revit": loaded}), flush=True)
    roster = d.read("one read of the model", "ducts.snapshot.roster", doc=doc)
    d.check("the read has content", len(json.dumps(roster)) > 1000)
    for at, (shared, folder, words) in enumerate(checks, 1):
        before = contents(Path(folder))
        d.check(f"project folder {at} has files", bool(before), folder)
        d.command(f"restart the Host on the shared folder {at}", "python", "tools/acceptance.py", "host", d.run, "--web",
                  env={"PE_TOOLS_SHARED_ROOT": shared})
        d.command(f"Settings lists project folder {at}", "node", "--import", "jiti/register", "tests/e2e/project-folder-list.ts",
                  d.origin, d.root / f"browser-{at}", d.evidence / f"folders-{at}", folder, *words.split("|"), limit=300, cwd="ts")
        d.check(f"project folder {at} is unchanged", contents(Path(folder)) == before, folder)
