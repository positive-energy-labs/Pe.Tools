"""Does Pe run in Revit on the SDK this checkout pins?

    python tools/drives/published-sdk.py <SDK version, optionally with +commit>

Reads the SDK version from the pe-revit that answers and from the assemblies loaded in Revit, then makes one read of the model.
"""
import json, sys; sys.path.insert(0, "tools")

from drive import Drive

LOADED = """Result(System.AppDomain.CurrentDomain.GetAssemblies()
    .Where(a => a.GetName().Name!.StartsWith("PeSdk.PeTools_") || a.GetName().Name!.StartsWith("Pe.Revit.Public") || a.GetName().Name!.StartsWith("Pe.Revit.Contracts") || a.GetName().Name!.StartsWith("Pe.Revit.Runtime"))
    .Select(a => new { name = a.GetName().Name, version = a.GetCustomAttributes(typeof(System.Reflection.AssemblyInformationalVersionAttribute), false)
        .Cast<System.Reflection.AssemblyInformationalVersionAttribute>().Select(v => v.InformationalVersion).FirstOrDefault() }).ToArray());"""


with Drive("published-sdk") as d:
    wanted = sys.argv[1]
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    version_info = d.sdk("the pe-revit that answers", "version")
    d.check("it is the pinned version", str(version_info.get("cliVersion") or "").startswith(wanted), version_info)
    doc = d.document()
    loaded = d.script("the SDK loaded in Revit", LOADED, doc)
    d.check("Revit runs the pinned version", bool(loaded) and all(str(one["version"]).startswith(wanted) for one in loaded), loaded)
    print("ANSWER", json.dumps({"cli": version_info, "revit": loaded}), flush=True)
    roster = d.read("one read of the model", "ducts.snapshot.roster", doc=doc)
    d.check("the read has content", len(json.dumps(roster)) > 1000)
