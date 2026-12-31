---
name: edit-loaded-families
description: Edit loaded families—type values via edit-shared-work, or resize geometry in place via EditFamily with Length validation, project-value preservation, duct/pipe connection checks, clean rollback on refusal, and single undo.
finds: change family parameters, edit loaded families, family types, type parameters, update families in the project, rename types, rename parameters, clean up parameter names, make the family match the cut sheet, replace loaded family, resize loaded family, resize family
---

# Edit loaded families

## Parameters and types
Follow `edit-shared-work` on the `families` route:
- Run `families.read` to capture drafted scope (picker changes do not read Revit; only a complete reading arms edits or planning). Keep native patch edits (`patch.edit`, where a saved Pod file goes by `{ pod, path, sha256 }`) and per-type edits mutually exclusive.
- Plan with `families.plan` and commit its sealed plan id with `families.apply` (direct writes pass `source`, `sources: [{ source, familyNames }]`, or `include` beside `work`; `writeIntent` does not take them). Check `leftOut`—it names every skipped family and why.
- Recovery verbs: **Start fresh** sets unreadable Work aside; **Carry over** reviews missing scope and named exclusions and applies them as one undoable Work write.

## Resizing a loaded family
Edit and reload **that same family** in place (`doc.EditFamily` -> `famDoc.LoadFamily`) in `mode:"commit"` for **one Revit undo** and clean rollback on failure. Never stop at text fields or leave a second family beside it.
- **Length only:** `types` takes numeric inches and converts only writable `SpecTypeId.Length` type parameters. Any non-Length, instance, formula, or read-only parameter is refused by name before anything changes—edit those via `families` (`edit-shared-work`).
- **Preserve project values:** `EditFamily` opens family defaults, not project-edited type values. Reload with `overwriteParameterValues = false`, then write only requested Length values onto project types. Snapshot every type and placed-instance parameter before and after: requested Length edits are expected; read-only or family-formula values are reported in `derivedChanges`; any other change rolls back naming what changed.
- **Connections and refusals:** Check every connected duct or pipe before and after (through duct/pipe fittings). If Revit refuses the reload or any connection is lost, roll back, change nothing, and give Revit's own reason in plain words. No system detach, retry, or detach-and-reconnect.

```csharp
public sealed class Script : PeScriptContainer {
  sealed class KeepValues : IFamilyLoadOptions {
    public bool OnFamilyFound(bool u, out bool p) { p = false; return true; }
    public bool OnSharedFamilyFound(Family f, bool u, out FamilySource s, out bool p) { s = FamilySource.Family; p = false; return true; }
  }
  static IEnumerable<Connector> Ports(Element? e) => ((e as MEPCurve)?.ConnectorManager ?? (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors.Cast<Connector>().Where(c => c.Domain is Domain.DomainHvac or Domain.DomainPiping && c.ConnectorType != ConnectorType.Logical) ?? [];
  static List<ElementId> Curves(Connector from) {
    HashSet<ElementId> seen = [from.Owner.Id]; Queue<Connector> q = new([from]); List<ElementId> ids = [];
    while (q.Count > 0) foreach (Connector r in q.Dequeue().AllRefs) {
      if (r.ConnectorType == ConnectorType.Logical || !seen.Add(r.Owner.Id)) continue;
      if (r.Owner is MEPCurve) ids.Add(r.Owner.Id);
      else if (r.Owner is FamilyInstance fi && fi.Category?.BuiltInCategory is BuiltInCategory.OST_DuctFitting or BuiltInCategory.OST_PipeFitting) foreach (var c in Ports(fi)) q.Enqueue(c);
    }
    return ids;
  }
  static string Val(Parameter p) { var inv = System.Globalization.CultureInfo.InvariantCulture; return !p.HasValue ? "" : p.StorageType switch { StorageType.Double => Math.Round(p.AsDouble(), 9).ToString("R", inv), StorageType.Integer => p.AsInteger().ToString(inv), StorageType.String => p.AsString() ?? "", StorageType.ElementId => p.AsElementId().Value.ToString(inv), _ => p.AsValueString() ?? "" }; }
  static Dictionary<(long, long), (string Scope, string Owner, string Name, bool Ro, string Raw, string Text)> Snap(IEnumerable<(string, string, Element)> els) =>
    els.SelectMany(x => x.Item3.Parameters.Cast<Parameter>().Where(p => p.Definition is not null).Select(p => (K: (x.Item3.Id.Value, p.Id.Value), V: (x.Item1, x.Item2, p.Definition.Name, p.IsReadOnly, Val(p), p.AsValueString() ?? Val(p))))).GroupBy(x => x.K).ToDictionary(g => g.Key, g => g.Last().V);
  public override void Execute() {
    var name = Arg<string>("family"); var typesObj = Arg<JObject>("types", new JObject());
    var fam = new FilteredElementCollector(doc!).OfClass(typeof(Family)).Cast<Family>().First(f => f.Name == name);
    var symIds = fam.GetFamilySymbolIds().ToList();
    var unitIds = new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Where(i => i.Symbol.Family.Id == fam.Id).Select(i => i.Id).ToList();
    IEnumerable<(string, string, Element)> All() => symIds.Select(id => doc.GetElement(id)).OfType<FamilySymbol>().Select(s => ("type", s.Name, (Element)s)).Concat(unitIds.Select(id => doc.GetElement(id)).OfType<FamilyInstance>().Select(u => ("instance", u.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? u.Name, (Element)u)));
    var beforeP = Snap(All());
    var beforeC = unitIds.Select(id => (FamilyInstance)doc.GetElement(id)).SelectMany(u => Ports(u).SelectMany(c => Curves(c).Select(id => (UId: u.Id, Mark: u.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? u.Name, CurveId: id, Domain: c.Domain.ToString())))).Distinct().ToList();
    List<(string Type, string Param, double Feet)> edits = []; HashSet<string> formulas = [];
    var fdoc = doc.EditFamily(fam);
    try {
      var fm = fdoc.FamilyManager;
      foreach (var tp in typesObj.Properties()) {
        if (!fm.Types.Cast<FamilyType>().Any(x => x.Name == tp.Name)) throw new InvalidOperationException($"Missing family type '{tp.Name}'.");
        foreach (var pv in ((JObject)tp.Value).Properties()) {
          var fp = fm.get_Parameter(pv.Name) ?? throw new InvalidOperationException($"Missing family parameter '{pv.Name}'.");
          if (fp.Definition.GetDataType() != SpecTypeId.Length) throw new InvalidOperationException($"Parameter '{pv.Name}' is {fp.Definition.GetDataType().TypeId}, not Length; edit via the families route (edit-shared-work).");
          if (fp.IsInstance || fp.IsDeterminedByFormula || fp.IsReadOnly) throw new InvalidOperationException($"Parameter '{pv.Name}' is instance, formula-driven, or read-only; edit via the families route (edit-shared-work).");
          if (pv.Value.Type is not (JTokenType.Integer or JTokenType.Float)) throw new InvalidOperationException($"Parameter '{pv.Name}' requires a numeric length in inches.");
          edits.Add((tp.Name, pv.Name, pv.Value.Value<double>() / 12.0));
        }
      }
      using (var t = new Transaction(fdoc, "Resize family")) {
        t.Start(); foreach (var g in edits.GroupBy(e => e.Type)) { fm.CurrentType = fm.Types.Cast<FamilyType>().First(x => x.Name == g.Key); foreach (var e in g) fm.Set(fm.get_Parameter(e.Param), e.Feet); }
        // Edit family geometry here when needed.
        fdoc.Regenerate(); t.Commit();
      }
      formulas = fm.Parameters.Cast<FamilyParameter>().Where(p => p.IsDeterminedByFormula).Select(p => p.Definition.Name).ToHashSet(StringComparer.Ordinal);
      if (fdoc.LoadFamily(doc, new KeepValues()) is null) throw new InvalidOperationException("Revit refused to reload the family.");
    } finally { fdoc.Close(false); }
    if (edits.Count > 0) {
      using var ta = new Transaction(doc, "Apply resized dimensions"); ta.Start();
      foreach (var e in edits) (symIds.Select(id => (FamilySymbol)doc.GetElement(id)).First(s => s.Name == e.Type).GetParameters(e.Param).FirstOrDefault(x => x.Definition.GetDataType() == SpecTypeId.Length && !x.IsReadOnly) ?? throw new InvalidOperationException($"Type '{e.Type}' parameter '{e.Param}' is missing or read-only.")).Set(e.Feet);
      doc.Regenerate(); ta.Commit();
    }
    var asked = edits.Select(e => (e.Type, e.Param)).ToHashSet(); var afterP = Snap(All()); List<object> derived = []; List<string> unexpected = [];
    foreach (var (k, b) in beforeP) {
      if (!afterP.TryGetValue(k, out var a)) { if (!b.Ro && !formulas.Contains(b.Name)) unexpected.Add($"{b.Scope} {b.Owner}.{b.Name}: '{b.Text}' -> <removed>"); continue; }
      if (a.Raw == b.Raw || (b.Scope == "type" && asked.Contains((b.Owner, b.Name)))) continue;
      if (a.Ro || formulas.Contains(b.Name)) derived.Add(new { scope = b.Scope, owner = b.Owner, name = b.Name, before = b.Text, after = a.Text });
      else unexpected.Add($"{b.Scope} {b.Owner}.{b.Name}: '{b.Text}' -> '{a.Text}'");
    }
    if (unexpected.Count > 0) throw new InvalidOperationException($"Resize changed {unexpected.Count} unrequested parameter(s); rolled back: {string.Join(", ", unexpected)}");
    List<object> kept = []; List<string> lost = [];
    foreach (var b in beforeC) if (doc.GetElement(b.UId) is { } u && Ports(u).Any(c => Curves(c).Contains(b.CurveId))) kept.Add(new { unitId = b.UId.Value, unit = b.Mark, curveId = b.CurveId.Value, domain = b.Domain }); else lost.Add($"{b.Mark} ({b.UId.Value}) -> {b.CurveId.Value}");
    if (lost.Count > 0) throw new InvalidOperationException($"Reload lost {lost.Count} of {beforeC.Count} connected duct/pipe ends; rolled back: {string.Join(", ", lost)}");
    Result(new { family = name, placed = unitIds.Count, checkedCount = beforeC.Count, keptCount = kept.Count, lostCount = 0, kept, derivedChanges = derived });
  }
}
```
