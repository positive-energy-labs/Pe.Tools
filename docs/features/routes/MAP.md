# Shared editing crusade

Draft 1 against main `19856212b6`. Planning only. This narrows the [foundations map](../host/MAP.md) to editing, including J2 and J5. Its rulings stand. Move durable decisions to ADRs and feature ledgers at close, then delete this map.

**Success means an engineer can correct a loaded fan type once from Sheet, Families or Pea.** Six placed fans share the type. Filter Sheet to two of them. Stage 450 CFM over 500. Families shows the same draft. Preview identifies one write affecting six fans. Applying it leaves an unrelated draft alone. Reopen either view and see what Revit kept and where 450 came from.

## What goes through Work

Every authored change in these products starts in Work. Pea can inspect, stage, preview and, when instructed or permitted, apply it with the GUI closed. A product chooses which actions to expose. Only the capability decides what the action changes, when it is possible and how to recover.

| Intent | Where the draft lives | What Apply does | Scope here |
|---|---|---|---|
| Correct the loaded type's airflow | Project parameter Work for this document | Write the type parameter once through the existing Revit operation | Pea, Sheet and editable loaded Families |
| Correct a single fan's instance mark | Same Work, keyed to the instance | Write just that fan | Pea and Sheet |
| Change a formula in `family.json` | Work for the family definition | Save the spec. Building an RFA and loading it into a project are explicit actions with their own outcomes | Check the design against this case. Defer Foundry expansion |
| Rename a type from a header | Work for the rename, addressed by type | Run a rename operation with its own conflict checks | Defer both operation and UI until justified |

Reading, selecting and filtering require no draft. A source, a recorded engineering decision and a receipt each keep their existing lifetime. Follow [shared capabilities](../../adr/0077-shared-capabilities-after-admission.md), [Pod parity](../../adr/0078-a-pod-and-a-built-in-are-one-product-record.md) and [recorded decisions](../../adr/0079-recorded-decisions-are-write-once-files-in-the-project-home.md).

## Contracts to settle on one base before splitting implementation

1. **Resolve the actual owner.** Extend [the native operations](../../../dotnet/Pe.App/Host/ParameterBridgeOps.cs) and generate consumers. Return document, owner UniqueId, instance or type scope, exact parameter identity, typed value, units, observed basis, and affected count or a reason it is unknown. Recheck document, target and value at write. A label, rounded display value or row number cannot establish identity. Ambiguous cells explain why they are read-only.
2. **Share the draft.** Reuse [parameterValuesWork and canonicalTargetKey](../../../ts/packages/host-contracts/src/agent/design-alternatives.ts). One document can have many views of one set of edits. Adapt [WorkRoute](../../../ts/apps/web/src/work/work-route.tsx) so a view can also display several Work records. History and restore resolve the record independently of the screen that created it. Alternatives stay isolated until adopted.
3. **Stage a gesture once.** Route [cell edits](../../../ts/apps/host/src/cell-edit.ts) and Pea through the same resolution and validation. Normalize units, combine identical edits to one target, reject conflicts. A stale or locked member rejects the whole gesture and identifies the cell. One undo covers a mixed paste. Distinguish clearing a value from dropping a draft. Keep a Pea suggestion distinct from a person's edit and accept or reject the exact suggestion version.
4. **Apply precisely what was previewed.** [Write](../../../ts/packages/host-core/src/commands.ts) binds preview to the submitted targets, draft versions, document and observed values. Show hidden effects of a type edit. Exclude unrelated drafts. Recheck before writing. Retire only confirmed edits whose drafts still match. Keep failures and newer edits. Undo removes pending work. [Put-back](../../../ts/packages/host-internal/src/put-back.ts) reverses a confirmed write only when the old value is restorable and the current value still matches the receipt.
5. **Keep the UI replaceable.** The [grid](../../../ts/packages/ui/src/grid/grid.tsx) owns keyboard movement, ranges, paste and feedback. Products supply columns, bindings and actions. Link subjects across table, drawing and Revit without stealing focus. Make selecting in Revit deliberate. Open evidence at the cited PDF region and return to the same selection. A revised source flags the discrepancy without changing the model.

## Order and proof

Wave: 0 w0/baseline w0/contracts

Freeze the starting SHA. Inventory what already passes. Independently enumerate writable instance and type cells in a real mechanical schedule and a loaded family. Record counts, refusals and expected owners. Reproduce duplicate labels, identical rounded displays, a locked group and filtered instances. Trace the [Sheet resolver](../../../ts/apps/host/src/slots/sheet.ts) for a possible instance ID surviving type resolution. Treat this as a hypothesis. Settle the five contracts above with failing examples for confirmed gaps.

Wave: 1 w1/owners w1/write

Take the riskiest case into Revit first. Prove exact schedule membership against independently read owners, including two rooms whose rows look alike. Drive the six-fan change through [ParameterValueApplier](../../../dotnet/Pe.Revit.DocumentData/Parameters/ParameterValueApplier.cs). Read all six and a control type independently. Report edited versus eligible counts. Refusing every edit fails. In parallel prove that a stale preview, wrong document or newer draft cannot silently substitute another write.

Wave: 2 w2/work w2/grid w2/evidence

Drive Pea through the built host with no route mounted. Stage, inspect, correct, apply, reopen and conditionally put back. Run J2 with Fans, including an intervening change that must survive. In Chromium prove one keyboard paste and undo, linked selection, a manual PDF citation, return to cell and a revised source. Reuse existing readers and viewers. Defer automated extraction.

Wave: 3 w3/sheet w3/loaded-families

Build both views together. Sheet is the first route back. Run the opening journey in both directions and from Pea. Show an editable loaded-type table without requiring a family file. Run J5 with a parameter and a firm setting. Stale either draft and nothing stages. Lock one grouped member and nothing writes. Then succeed on the parameter and fail the file write. Keep both outcomes in the receipt. Undo removes only the outstanding draft.

Wave: 4 w4/pod w4/remove-duplicates

Give an independent Pod author the public packages and a different equipment table. Require a type edit, an instance edit and a refusal without host changes or copied staging, history or write logic. Remove one original view in a test build. Reopen its draft, evidence and receipt elsewhere. Delete redundant paths once their cases pass. Keep engineering calculations and Foundry execution with their owners.

## Proposed launch terms

Ceiling: +4000L

Provisional net production growth. Recheck against the baseline before launch. If the estimate breaks, redraw the work before increasing scope. Keep broader Sizing, Standards, Space and product navigation decisions separate.

| Responsibility | Proposed provider and exceptions |
|---|---|
| Direction | Gemini Neon given current Claude usage. Recheck quota before staffing |
| Implementation, integration and live proof | Codex, with a separate driver on frozen candidates |
| Public contracts, data loss and installed surfaces | Independent Gemini reviewer for Codex work. Claude Opus for Gemini work if available. No Codex reviews |

Before launch, verify paths and assumptions with independent readers and obtain owner approval of scope, ceiling and provider choices. Run on Linux with Revit proof on disposable model copies through fleet and pe-revit. Finish with `pnpm --dir ts verify:land`, journey evidence at the candidate SHA and no new defects. Record any unproved claims explicitly. This draft grants no authority to launch or move main.
