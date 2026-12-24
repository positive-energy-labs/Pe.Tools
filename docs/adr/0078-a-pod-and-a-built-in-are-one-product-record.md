# 0078. A Pod and a built-in product are one product record

Accepted by the owner on 2026-12-24. Amends [0077](0077-shared-capabilities-after-admission.md): a Page is no longer an author, and its closing sentence about `pe.work()` and `pe.settings()` is replaced by `pe.cells`. Extends [0071](0071-stateless-reads-real-scope-work-and-active-work-route.md) and [0046](0046-a-product-lives-in-one-folder.md). Preserves [0045](0045-pages-only-pod-ui.md).

## Context

A built-in product declares cells. `product()` derives its Work schema, editable paths and setting owners from them, and the kernel stores Work, undo, checkpoints and Alternatives as rows keyed by route name. A Pod had none of this. Its only state was `pe.state()`: one event log per Page, shared by every document, outside settings tiers, undo and History. Hydronic's chosen pipe sizes followed the Page into the next project.

The queued fix gave Pods their own Work registry, their own settings registry and two whole-document schemas. Every grid, catalog and settings feature would then be built twice. One bad field would invalidate a whole document. A registry that mirrors the disk needs boot, vanish and failed-scan handling that a lookup does not.

A Page's raw Revit reads also bypass the read door, so History keeps no answer for them and a Pod shows nothing at a History point.

## Decision

- **One record.** `pod.json` may declare `cells`. Each has a name, a domain, a home (`setting` or `work`) and whether it is kept per subject. They produce the record `product()` produces. A cell's domain may be a JSON Schema, which covers nested and sparse shapes. A product with no cells is complete: persistence, Revit and scripts are all optional.
- **Derived, never registered.** The product list is the compiled built-ins plus the Pod index's last good scan, resolved when it is used. A Pod's id is its Work route and its setting owner. An id that matches a built-in route key, Work route or setting owner is refused at admission with that reason.
- **Only the source differs.** A Pod's files can change or vanish and it has no host code. After admission nothing branches on where a product came from.
- **Stored bytes survive a schema.** Work is patched as stored. An edit is refused only when it introduces a problem. A cell that is unknown or invalid under today's declaration is kept, shown with its problem and left out of calculation. A Pod has no schema version. When a Pod is gone or unreadable, its last good declaration serves, its Work is read-only and nothing is deleted. Stored Work stays readable with no declaration at all.
- **Authors are people and Pea.** A Page is the surface recorded on the edit, so a person undoes what they did there and nobody else's.
- **One reading path.** A Page's read-only Revit reads go through the read door. History keeps their answers and the feed marks them stale, as for a built-in reading.
- **One feed.** The shell relays its feed to the Pages it frames. A Page opened on its own reads the feed itself.
- **One Page call, `pe.cells`.** `pe.state`, its log and its Pea tools are deleted together once every example Pod has moved.

## Consequences

Pea finds, reads and edits a Pod's cells through the rows it uses for Fans. `/settings` shows a Pod's setting cells. Checkpoints and Alternatives already read rows, so they capture Pod Work with no new code.

The kernel must stop doing four things, for built-ins too: loading an invalid document as defaults at the live revision, accepting an unknown route unvalidated, reporting a failed cold Pod scan as an empty ready list, and attributing a person's click to the Page.

Work stays on one machine, so a coworker sees a choice only after it is applied to the model, or recorded as a shared decision under [0079](0079-recorded-decisions-are-write-once-files-in-the-project-home.md). A built-in added later under an installed Pod's id would inherit that Pod's Work.

Proof is one journey on Hydronic with Manual J as the control, held in the [Pods ledger](../features/pods/LEDGER.md).

## Considered options

- **Pod state as files in a home folder.** Simplest. It gives up per-author undo, checkpoints and Alternatives.
- **Every product a Pod, Fans included.** One loader, but it loses compiled host reads and needs runtime host code, which ADR 0045 rejected.
- **Intent stored in the Revit model.** Coworkers would share it, but nothing could be edited with Revit closed.
