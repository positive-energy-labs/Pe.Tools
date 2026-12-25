"""Does revit.detail.elements answer for a loaded family type by its number, with that type's own UniqueId and Model? Changes nothing.

    python tools/drives/type-by-number.py <alias> [--session <name>]

Type numbers come from revit.catalog.loaded-families, for mechanical equipment, placed or not. Revit itself is asked for the same types
by script, and the two must agree on every one. It fails when no type is unplaced or no Model is filled in, because then nothing was proved
about them. Names and models are kept as evidence, not printed.
"""
import sys; sys.path.insert(0, "tools")
from collections import Counter

from drive import Drive

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
TYPES = """using Autodesk.Revit.DB;
var placed = new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Select(e => e.GetTypeId()).ToHashSet();
Result(new FilteredElementCollector(doc).OfClass(typeof(FamilySymbol)).OfCategory(BuiltInCategory.OST_MechanicalEquipment)
    .Cast<FamilySymbol>().Select(type => new { id = type.Id.Value, uniqueId = type.UniqueId, placed = placed.Contains(type.Id),
        model = type.get_Parameter(BuiltInParameter.ALL_MODEL_MODEL)?.AsString() }).ToArray());
"""

with Drive("type-by-number") as d:
    alias = sys.argv[1]
    d.setup("--year", "2026", "--model", f"{alias}=A.rvt")
    doc = d.document()
    opened = d.script("how the copy opened", OPENED, doc)
    d.check("the copy is apart from its central", opened["detached"] or not opened["workshared"], opened)
    catalog = d.read("loaded families", "revit.catalog.loaded-families", {
        "filter": {"categoryNames": ["Mechanical Equipment"], "placementScope": "AllLoaded"}, "budget": {"maxEntries": 1000}}, doc=doc)
    numbers = [row["typeId"] for family in catalog["families"] for row in family["types"]]
    d.check("the catalog lists types", numbers, catalog["summary"])
    detail = d.read("those types by number", "revit.detail.elements", {"query": {
        "kind": "ElementReferences", "elementIds": numbers, "parameterQuery": {"parameters": [{"name": "Model"}]}}}, doc=doc)
    answered = {row["elementId"]: row for row in detail["entries"]}
    revit = {row["id"]: row for row in d.script("the same types, asked of Revit", TYPES, doc)}

    def told(number):
        row = answered.get(number)
        model = next((p for p in row.get("requestedParameters") or [] if p["found"]), None) if row else None
        return row and {"class": row["className"], "uniqueId": row["elementUniqueId"], "model": (model or {}).get("value") or ""}

    wrong = {number: {"told": told(number), "revit": revit.get(number)} for number in numbers if number not in revit or told(number) != {
        "class": "FamilySymbol", "uniqueId": revit[number]["uniqueId"], "model": revit[number]["model"] or ""}}
    known = [revit[number] for number in numbers if number in revit]
    unplaced, filled = sum(not row["placed"] for row in known), sum(bool(row["model"]) for row in known)
    print(f"  {len(numbers)} types, {unplaced} unplaced, {filled} with a Model; {len(wrong)} disagree; "
          f"issues: {dict(Counter(issue['code'] for issue in detail['issues']))}", flush=True)
    d.check("every type number gives that type's own UniqueId and Model", not wrong, wrong)
    d.check("an unplaced type and a filled Model were among them", unplaced and filled, {"unplaced": unplaced, "filled": filled})
