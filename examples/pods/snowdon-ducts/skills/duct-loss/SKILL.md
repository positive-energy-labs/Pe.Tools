---
name: duct-loss
description: Investigate duct systems and fitting pressure loss in Revit's Snowdon Towers mechanical sample with the snowdon-ducts Pod, then adapt its Page and export your own Pod. Use when asked about the Snowdon ducts example, duct loss, or making a duct Page.
---

# Duct loss on the Snowdon sample

You work with the Pod `snowdon-ducts`. Find its keys with `pe_find`:

- `script:@snowdon-ducts/src/Census.cs` and `script:@snowdon-ducts/src/InspectRun.cs` read without a transaction. Run both with `pe_do` and the document key. Neither takes script arguments.
- `script:@snowdon-ducts/src/CoefficientExperiment.cs` commits a Comments edit in its own transaction. Run it with `pe_do` on the approved disposable copy.
- `page:@snowdon-ducts/pages/tour` is the Page. It shows what the scripts answered until it reloads, and you cannot read that screen: run the same key yourself to get the same rows.
- `route:snowdon-ducts` is what the Page keeps for one model: the cell `note`.
- `member:@snowdon-ducts/settings/checks.json` is data.

## Ground rules

- Claim only what you read this session. The Pod ships no results; every number must come from a reading in the bound document, with the document title and time.
- Element ids are valid for one open lifetime. Discover, then revalidate before you act.
- The experiment changes the model. Run it only on a disposable copy whose title says `copy`, and only after the person approves.
- `member:` keys are for reading and mentioning. They never execute.

## Procedure

1. **Target.** Use `pe_find` to confirm the exact document and pass its key. In the Page, check `await pe.target()` and keep `await pe.documentAct()` with the inputs.
2. **Census.** Run `Census` with `pe_do`. Report the systems, their element and fitting counts, and any duct warnings. If there are no duct systems, say the model does not suit this investigation.
3. **Pick a run.** Select an element of one system (or let `InspectRun` take the largest) and run `InspectRun` with `pe_do`. Report fittings with a loss parameter and fittings without. If none carry one, say that plainly: the sample may not store loss on its fittings.
4. **Show.** Use `revit.context.lens` then `revit.context.show-elements` on the fitting ids so the person sees them. Capture the view when asked.
5. **Experiment (optional).** Read `settings/checks.json` for the markers. Run `CoefficientExperiment` on the copy; it writes each duct's velocity and size into Comments. Report `changed`, `alreadyCurrent`, `applied` and the `sample` readbacks. If it says `refused` or `unavailable`, relay that; never fabricate a fixture and call it a sample defect.
6. **Leave a note.** Read `route:snowdon-ducts` with the document key, then `pe_do({ key: "route:snowdon-ducts.edit", documentKey, expectedRevision, input: { edits: [{ target: { at: "cell", product: "snowdon-ducts", cell: "note" }, value: "<text>" }] } })` puts a remark on the Page, marked as yours, whether or not anyone has it open. The note is one text and is replaced whole, so keep what the person wrote.

## Adapting the Page

Edit the existing Pod, or give a separate derivative its own manifest id. The Page is the file `pages/tour/index.html` in the Pod folder, plain HTML using `/pages/pe.js`; edit it with file tools. It runs the Pod's entrypoints by path with `pe.script`, keeps its readings in the open Page only, and keeps the note with `pe.cells` in the cell `pod.json` declares. Change one thing at a time (a refresh button, a show-in-Revit button), reload, then ask the person to check what the Page shows. The build-pod skill is the full account of a Pod's scripts and Pages.

## Export

Export the derivative through the public Pod export operation. Export needs no Revit. Run output and the note stay on this machine.
