"""Save an independent, unshared copy of a catalog model beside the catalog, so tests can save it.

    python tools/drives/standalone-model.py <alias>
"""
import sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

COUNT = """using Autodesk.Revit.DB;
int Of(BuiltInCategory c) => new FilteredElementCollector(doc).OfCategory(c).WhereElementIsNotElementType().GetElementCount();
Result(new { shared = doc.IsWorkshared, ducts = Of(BuiltInCategory.OST_DuctCurves), equipment = Of(BuiltInCategory.OST_MechanicalEquipment) });
"""

with Drive("standalone-model", needs="windows") as d:
    alias = sys.argv[1]
    entry = acceptance.local_models(acceptance.model_catalog())[alias]
    source = Path(entry["path"]["value"])
    target = acceptance.catalog_file().parent / f"{alias}-standalone.rvt"
    d.check("no copy yet", not target.exists(), str(target))
    year = acceptance.model_year(source)
    d.setup("--year", year, *(["--all-addins"] if year == "2025" else []), "--model", f"{alias}=A.rvt")
    doc = d.document()
    before = d.script("count before", COUNT, doc)
    d.sdk("save", "doc", "save", "--id", f"acc-{d.run}", "--doc", doc["openId"], "--out", target, "--worksets", "strip")
    d.check("the copy is not shared", not acceptance.detach(target), acceptance.model_header(target, "Worksharing"))
    after = d.script("count after", COUNT, d.document(target.name))
    d.check("same contents", after == {**before, "shared": False}, [before, after])
