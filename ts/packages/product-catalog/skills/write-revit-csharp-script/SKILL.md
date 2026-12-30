---
name: write-revit-csharp-script
description: Author C# Revit scripts offline or run them against a connected model. Use for one-off probes, gaps in host operations, and durable multi-step work. Covers inline snippets and workspace files; build-pod owns scripts that live in a Pod. Not for changing values a route shows (loaded family and type parameters, load calculations, parameter links); edit those with edit-shared-work and use their semantic apply command.
finds: write a script, c# script, revit api, automate, bulk change, tag everything, create sheets, place views, rename, export, print, pdf, anything revit can do, custom tool, macro
---

# Write Revit C# Script

## Method

- Write source and declare Pod entrypoints offline. Keep model-specific assumptions explicit. Before executing, use pe_find for the exact documentKey and session if ambiguous. Use pe_do for every script, including reads.
- For an inline probe use pe_do({ key: "op:scripting.execute", documentKey, input: { scriptContent: "Result(new { doc.Title, count = selection.Count });" } }). Write statements or one concrete PeScriptContainer with public override void Execute(). Use doc for the target. uidoc is null and selection empty when it is inactive.
- Read without a transaction, including on read-only documents. For one edit use Transact("Rename view", () => view.Name = name);
- For one undo entry around multiple commits, pass your rename and tag actions like this.
  TransactGroup("Update views", () => { Transact("Rename", rename); Transact("Tag", tag); });
  An exception escaping either helper rolls back its work. Earlier commits outside it can survive a throw, Stop or timeout. Dispose native transactions you open.
- Stop and timeout are cooperative. Call ThrowIfCancelled() inside loops and pass ct to cancellable APIs. Pea runs suppress Revit dialogs. Check dialog diagnostics, avoid branching on an automatic answer and never block on a custom window.
- Runs are real by default. To preview, put rollback: true beside scriptContent in input, or add --rollback to pea script execute. Only the target document's transaction group rolls back. A workshared model must be a detached copy to preview. The script runs inside Revit and can still change other documents or write files.
- Check diagnostics, failures, changes.summary, changes.kept and changes.otherDocuments even after a failure. A null or missing kept means retention is unknown. A failed run can still report kept commits. added, modified and deleted each list elements as { id, uniqueId }, may describe rolled-back edits and stop at 2,000 (check total, and unknown for elements with no uniqueId). Read back the affected documents before reporting success or retrying.
- Scope every collector to the categories or classes you need. When you must read parameters across many elements, iterate element.ReadableParameters(), never element.Parameters: some models carry hidden built-in parameters whose StorageType read kills Revit outright, and no catch or rollback survives it.
- Use Result(value) once for JSON data, WriteLine for short diagnostics, Notify for progress and Artifacts.WriteJson/WriteCsv/WriteText for durable evidence. Report the script, target, preview or real execution, observed effects and verification gaps.

For reusable scripts see skill:@product/skills/build-pod. For a family from a cut sheet follow build-revit-family.
