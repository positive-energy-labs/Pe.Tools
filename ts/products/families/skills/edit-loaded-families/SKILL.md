---
name: edit-loaded-families
description: Edit loaded families—type values via edit-shared-work, or resize geometry in place via EditFamily with duct/pipe connection checks, clean rollback on refusal, and single undo.
finds: change family parameters, edit loaded families, family types, type parameters, update families in the project, rename types, rename parameters, clean up parameter names, make the family match the cut sheet, replace loaded family, resize loaded family, resize family
---

# Edit loaded families

## Parameters and types
For parameter or type edits, follow `edit-shared-work` on the `families` route (read, preview, apply, and report skipped families).

## Resizing a loaded family
Resizing a loaded family edits and reloads **that same family** in place (`doc.EditFamily` -> `famDoc.LoadFamily`). Never stop at text fields or leave a second family beside it. Run in `mode:"commit"` so the outer `TransactionGroup` gives **one Revit undo** across the reload and rolls back cleanly if anything fails.

Check every connected duct or pipe on placed instances **before and after** reload (following through duct or pipe fittings Revit inserts). **If Revit refuses the reload, roll back, change nothing in the project, and give Revit's own reason in plain words.** Do not detach systems, disconnect ducts or pipes, retry the reload, or attempt detach-and-reconnect. Pass `{family, types}` (inches); edit solids inside the `EditFamily` transaction at the marked line when needed.

```csharp
public sealed class Script : PeScriptContainer {
  sealed class Overwrite : IFamilyLoadOptions {
    public bool OnFamilyFound(bool u, out bool p) => p = true;
    public bool OnSharedFamilyFound(Family f, bool u, out FamilySource s, out bool p) { s = FamilySource.Family; return p = true; }
  }
  static IEnumerable<Connector> Ports(Element? e) =>
    ((e as MEPCurve)?.ConnectorManager ?? (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors.Cast<Connector>()
      .Where(c => c.Domain is Domain.DomainHvac or Domain.DomainPiping && c.ConnectorType != ConnectorType.Logical) ?? [];
  static List<ElementId> ConnectedCurves(Connector from) {
    HashSet<ElementId> seen = [from.Owner.Id]; Queue<Connector> q = new([from]); List<ElementId> ids = [];
    while (q.Count > 0) foreach (Connector r in q.Dequeue().AllRefs) {
      if (r.ConnectorType == ConnectorType.Logical || !seen.Add(r.Owner.Id)) continue;
      if (r.Owner is MEPCurve) ids.Add(r.Owner.Id);
      else if (r.Owner is FamilyInstance fi && fi.Category?.BuiltInCategory is BuiltInCategory.OST_DuctFitting or BuiltInCategory.OST_PipeFitting)
        foreach (var c in Ports(fi)) q.Enqueue(c);
    }
    return ids;
  }
  public override void Execute() {
    var name = Arg<string>("family");
    var fam = new FilteredElementCollector(doc!).OfClass(typeof(Family)).Cast<Family>().First(f => f.Name == name);
    var units = new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Where(i => i.Symbol.Family.Id == fam.Id).ToList();
    var before = units.SelectMany(u => Ports(u).SelectMany(c => ConnectedCurves(c)
      .Select(id => (UId: u.Id, Mark: u.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? u.Name, CurveId: id, Domain: c.Domain.ToString()))))
      .Distinct().ToList();
    var fdoc = doc.EditFamily(fam);
    try {
      using (var t = new Transaction(fdoc, "Resize family")) {
        t.Start(); var fm = fdoc.FamilyManager;
        foreach (var tp in Arg<JObject>("types", new JObject()).Properties()) {
          fm.CurrentType = fm.Types.Cast<FamilyType>().First(x => x.Name == tp.Name);
          foreach (var pv in ((JObject)tp.Value).Properties())
            fm.Set(fm.get_Parameter(pv.Name) ?? throw new InvalidOperationException($"Missing parameter '{pv.Name}'"), pv.Value.Value<double>() / 12);
        }
        // Edit family geometry here when needed.
        fdoc.Regenerate(); t.Commit();
      }
      if (fdoc.LoadFamily(doc, new Overwrite()) is null)
        throw new InvalidOperationException("Revit refused to reload the family.");
    } finally { fdoc.Close(false); }
    List<object> kept = []; List<(long unitId, string unit, long curveId, string domain)> lost = [];
    foreach (var b in before) {
      var u = doc.GetElement(b.UId);
      if (u is not null && Ports(u).Any(c => ConnectedCurves(c).Contains(b.CurveId)))
        kept.Add(new { unitId = b.UId.Value, unit = b.Mark, curveId = b.CurveId.Value, domain = b.Domain });
      else
        lost.Add((b.UId.Value, b.Mark, b.CurveId.Value, b.Domain));
    }
    if (lost.Count > 0)
      throw new InvalidOperationException($"Reload lost {lost.Count} of {before.Count} connected duct/pipe ends; rolled back: " + string.Join(", ", lost.Select(x => $"{x.unit} ({x.unitId}) -> {x.curveId}")));
    Result(new { family = name, placed = units.Count, checkedCount = before.Count, keptCount = kept.Count, lostCount = lost.Count, kept, lost });
  }
}
```
