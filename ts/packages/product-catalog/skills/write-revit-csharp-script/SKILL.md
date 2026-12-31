---
name: write-revit-csharp-script
description: Author/run C# Revit scripts (mode read/preview/commit, outer TransactionGroup, allowIrreversible default false blocking DocumentSaving/SaveAs/Sync/Closing -> IRREVERSIBLE_EVENT_BLOCKED; RunEnvelope.cs, RunContracts.cs). Use offline or on a connected model for one-off probes, gaps in host operations, and multi-step work (inline snippets and workspace files; build-pod owns Pod scripts). Not for changing values a route shows (loaded family and type parameters, load calculations, parameter links); edit those with edit-shared-work and use their semantic apply command.
finds: checked out, pipe size, spreadsheet, supply air, design conditions, fan coils, write a script, c# script, revit api, automate, bulk change, tag everything, create sheets, place views, rename, export, print, pdf, anything revit can do, custom tool, macro, allowIrreversible, allow irreversible, irreversible, save model, save guard, without permission, TransactionGroup, transaction group, RunEnvelope, IRREVERSIBLE_EVENT_BLOCKED, DocumentSaving, DocumentSavingAs, DocumentSynchronizingWithCentral, DocumentClosing
---

# Write Revit C# Script

Write scripts and Pod entrypoints offline. State model assumptions. Resolve documentKey and session with find(). Check run receipts, including reads.

- Read without transactions, even on read-only documents: run({ language: "cs", documentKey, mode: "read", source: "Result(new { doc.Title });" }).
- Edit with Transact("Rename view", () => view.Name = name); group commits for one undo entry:
  TransactGroup("Update views", () => { Transact("Rename", rename); Transact("Tag", tag); });
  Escaping exceptions roll back that helper. Earlier outside commits can survive throws, Stop or timeout. Dispose native transactions.
- Stop and timeout are cooperative. Call ThrowIfCancelled() in loops and pass ct to cancellable APIs. Pea suppresses Revit dialogs. Check diagnostics, never rely on automatic answers or block on custom windows.
- RunEnvelope wraps the target in a TransactionGroup. Modes "read" (default) and "preview" roll back. "commit" assimilates on success and alone permits `allowIrreversible: true`, which skips the group. Preview workshared models on detached copies (`PREVIEW_WORKSHARED_ATTACHED`).
- With `allowIrreversible: false` (default), DocumentSaving, DocumentSavingAs, DocumentSynchronizingWithCentral and DocumentClosing (initially open documents) trigger cancellation, BlockedIrreversibleEvents, rollback and IRREVERSIBLE_EVENT_BLOCKED. Direct disk writes and other documents' edits escape rollback. See dotnet/Pe.Revit/Operations/RunEnvelope.cs and dotnet/Pe.Shared.HostContracts/Run/RunContracts.cs.
- Even failures can keep commits. Check diagnostics, failures, changes.summary, changes.kept (null/absent means unknown) and changes.otherDocuments. added, modified and deleted list up to 2,000 { id, uniqueId } each, including rollbacks. Check total and unknown (no uniqueId). Reread affected documents before reporting success or retrying.
- Revit 2024+: read duct ports with DuctPorts.Read and pipe totals with RBS_PIPE_FLOW_PARAM. All-zero pipe flows may be uncalculated. Report them unavailable. Network-based duct calculations or closed-loop hydronic analysis can make `Connector.Flow` crash Revit. Pe checks direct script and Pod calls against open models and links, including opening models or enabling either setting. Reflection, libraries and later changes can bypass checks.
- Filter collectors by category or class. Iterate element.ReadableParameters(), never element.Parameters. Reading hidden built-in StorageType can kill Revit beyond catch or rollback.
- Use Result(value) once for JSON, WriteLine for diagnostics, Notify for progress and Artifacts.WriteJson/WriteCsv/WriteText for evidence. Report script, target, mode, effects and gaps.

## Trace duct terminals

End-only walks miss side taps and grilles. Follow End and Curve ports through fittings. Pass ductId for a duct on a system. Compare terminal IDs with MechanicalSystem.Elements and report gaps.

```cs
var duct = (Duct)doc.GetElement(new ElementId(Arg<long>("ductId")));
var system = duct.MEPSystem.Id.Value;
var seen = new HashSet<long>();
var terminals = new List<long>();
var todo = new Stack<long>(new[] { duct.Id.Value });
while (todo.Count > 0) {
    ThrowIfCancelled();
    var id = todo.Pop();
    if (!seen.Add(id)) continue;
    var category = doc.GetElement(new ElementId(id)).Category.Id.Value;
    if (category == (long)BuiltInCategory.OST_DuctTerminal) { terminals.Add(id); continue; }
    if (category == (long)BuiltInCategory.OST_MechanicalEquipment) continue;
    foreach (var port in DuctPorts.Read(doc, new[] { id }).Elements.Single().Ports)
        if (port.System.Id == system)
            foreach (var peer in port.PhysicalPeers) todo.Push(peer.ElementId);
}
Result(terminals);
```

For reusable scripts see skill:general/build-pod. For a family from a cut sheet follow build-revit-family.
