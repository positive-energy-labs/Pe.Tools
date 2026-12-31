---
name: write-revit-csharp-script
description: Author/run C# Revit scripts (mode read/preview/commit, outer TransactionGroup, allowIrreversible default false blocking DocumentSaving/SaveAs/Sync/Closing -> IRREVERSIBLE_EVENT_BLOCKED; RunEnvelope.cs, RunContracts.cs). Use offline or on a connected model for one-off probes, gaps in host operations, and multi-step work (inline snippets and workspace files; build-pod owns Pod scripts). Not for changing values a route shows (loaded family and type parameters, load calculations, parameter links); edit those with edit-shared-work and use their semantic apply command.
finds: checked out, pipe size, spreadsheet, supply air, design conditions, fan coils, write a script, c# script, revit api, automate, bulk change, tag everything, create sheets, place views, rename, export, print, pdf, anything revit can do, custom tool, macro, allowIrreversible, allow irreversible, irreversible, save model, save guard, without permission, TransactionGroup, transaction group, RunEnvelope, IRREVERSIBLE_EVENT_BLOCKED, DocumentSaving, DocumentSavingAs, DocumentSynchronizingWithCentral, DocumentClosing
---

# Write Revit C# Script

## Method

- Write source and declare Pod entrypoints offline. Keep model-specific assumptions explicit. Before executing, use find() for the exact documentKey and session if ambiguous. Use run for every script, including reads.
- For an inline probe use run({ language: "cs", documentKey, mode: "read", source: "Result(new { doc.Title });" }). Use the receipt to check what actually executed.
- Read without a transaction, including on read-only documents. For one edit use Transact("Rename view", () => view.Name = name);
- For one undo entry around multiple commits, pass your rename and tag actions like this.
  TransactGroup("Update views", () => { Transact("Rename", rename); Transact("Tag", tag); });
  An exception escaping either helper rolls back its work. Earlier commits outside it can survive a throw, Stop or timeout. Dispose native transactions you open.
- Stop and timeout are cooperative. Call ThrowIfCancelled() inside loops and pass ct to cancellable APIs. Pea runs suppress Revit dialogs. Check dialog diagnostics, avoid branching on an automatic answer and never block on a custom window.
- Runs default to `mode: "read"` and `allowIrreversible: false` (`allowIrreversible: true` is valid only with `mode: "commit"`). Set `mode` to `"preview"` for rollback or `"commit"` to write (`pea run script.cs --mode preview`). `RunEnvelope` wraps the target document in an outer `TransactionGroup` (rolled back in `read`/`preview`, assimilated on success in `commit`, skipped only when `commit` + `allowIrreversible: true`). A workshared model must be a detached copy to preview (`PREVIEW_WORKSHARED_ATTACHED`).
- Save/close guard: whenever `allowIrreversible` is `false` (default), `RunEnvelope` attaches 4 pre-event cancellation guards — `DocumentSaving`, `DocumentSavingAs`, `DocumentSynchronizingWithCentral`, and `DocumentClosing` (for documents open at start) — cancels them (`args.Cancel()`), records `BlockedIrreversibleEvents`, rolls back the outer `TransactionGroup`, and fails with `IRREVERSIBLE_EVENT_BLOCKED`. The guard intercepts Revit document save/sync/close events, not direct disk I/O (e.g. `File.WriteAllText`) or edits to other open documents. Sources: `dotnet/Pe.Revit/Operations/RunEnvelope.cs`, `dotnet/Pe.Shared.HostContracts/Run/RunContracts.cs`.
- Check diagnostics, failures, changes.summary, changes.kept and changes.otherDocuments even after a failure. A null or missing kept means retention is unknown. A failed run can still report kept commits. added, modified and deleted each list elements as { id, uniqueId }, may describe rolled-back edits and stop at 2,000 (check total, and unknown for elements with no uniqueId). Read back the affected documents before reporting success or retrying.
- On Revit 2024 and later, use `Pe.Revit.Ducts.DuctPorts.Read(document, ids)` for ports. Network-based duct calculations can make `Connector.Flow` crash Revit. Before execution Pe checks direct calls in the script and its Pod sources against open models and links, including combinations with opening a model or enabling the setting. Reflection, external libraries and later changes can escape that check.
- Scope every collector to the categories or classes you need. When you must read parameters across many elements, iterate element.ReadableParameters(), never element.Parameters: some models carry hidden built-in parameters whose StorageType read kills Revit outright, and no catch or rollback survives it.
- Use Result(value) once for JSON data, WriteLine for short diagnostics, Notify for progress and Artifacts.WriteJson/WriteCsv/WriteText for durable evidence. Report the script, target, preview or real execution, observed effects and verification gaps.

For reusable scripts see skill:general/build-pod. For a family from a cut sheet follow build-revit-family.
