"""The document-profiler and snowdon-ducts Pages on a real model: run their reads, keep a typed value over a reload, undo it.

    python tools/drives/pod-examples.py <alias or path of a mechanical model with duct systems>

Look at the pictures in ev/: each Page shows rows from this model, and after the reload only the typed value is left. Then snowdon-circuits:
type an override quickly on a real circuit, check it is saved whole, and undo it once. That part needs a model with circuits.
"""
import sys; sys.path.insert(0, "tools")

from drive import Drive

with Drive("pod-examples") as d:
    d.setup("--year", "2026", "--model", f"{sys.argv[1]}=A.rvt")
    d.serve_pages()
    doc = d.document()
    d.command("pages", "node", "--import", "jiti/register", "tests/e2e/pod-examples.ts",
              d.origin, doc["key"], str(d.evidence), limit=1200, cwd="ts")
    panels = d.script("panels with circuits", """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
Result(new FilteredElementCollector(doc).OfClass(typeof(ElectricalSystem)).Cast<ElectricalSystem>()
    .Where(c => c.BaseEquipment is not null).GroupBy(c => c.PanelName).OrderByDescending(g => g.Count()).Select(g => new { name = g.Key, circuits = g.Count() }).Take(3).ToList());""", doc)
    print(f"ANSWER circuits {panels}", flush=True)
    d.check("the model has a circuit to override", panels, "no panel with circuits: run this with an electrical model")
    d.command("circuit override", "node", "--import", "jiti/register", "tests/e2e/circuit-override.ts",
              d.origin, doc["key"], panels[0]["name"], str(d.evidence), limit=600, cwd="ts")
