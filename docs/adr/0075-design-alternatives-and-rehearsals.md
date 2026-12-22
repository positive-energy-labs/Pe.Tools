# 0075. A design alternative can be queried before it is built

Proposed 2026-12-17. Extends [History](0031-recording-at-host-input-services-history-in-the-shell.md), [model knowledge](0074-model-knowledge.md) and [the Timeline](0061-each-fact-has-one-owner-the-timeline-is-a-view.md). Preserves [ADR 0030](0030-pea-first-goal-core-plan-statecell.md) rules 4 and 5 and clarifies rule 9. Adoption copies intent into existing owners. The standalone fork remains separate.

## Context

Why did we reject layout B? Does the obstruction still matter? Could we shift the duct? These questions require the original decision, a comparison with today and a new calculation. A checkpoint can contain the last reading of a fan and newer authored airflow. Its timestamp alone cannot tell us which flow the calculation used.

## Decision

- **Select a design.** Pea, web and Pods resolve the same model evidence, Work revisions and optional alternative revision. Observed reality records openings, edits, sync outcomes and coverage. Design intent lives in Work. A named alternative forks from an immutable checkpoint with an explicit design parent. Never infer physical ancestry or authorship from sync order.
- **Record and explore.** `?at=` opens an immutable History point. Preserve saved answers with their actual dependencies, rules and omissions, including any mismatch with captured Work. A new question runs explicitly against compatible retained evidence. Label the new result separately, including any later evidence used. Missing inputs yield a gap. Only an explicit comparison or return to live selects today's state. A comparison names both sides independently.
- **Edit once.** A product can present several owners. Resolve each proposed change to its owner's stable target and field, including the scope of a type edit. A projection or cached reading supplies evidence. Only authored intent participates in adoption. A pinned crossing retains its subject, path, position, presentation and evidence. Camera and visibility changes alone never change collision inputs.
- A **rehearsal** runs a specified recipe in Revit, reads the consequences and rolls back. Bind its output to the exact opening, alternative revision, Work inputs and typed recipe ([ADR 0077](0077-shared-capabilities-after-admission.md)). Retain observations of the affected area and engineering systems. Changed IDs help find effects but cannot certify completeness. A proposal can contain sketches beyond the rehearsed part. Apply each change once.
- Only a confirmed rehearsal earns “checked in Revit” for the facts actually checked. Keep its evidence outside every real-document lookup, even after restart. Uncertain restoration is an incident, never a successful rehearsal. Only writable, non-workshared documents outside a transaction qualify. A detached copy may still be workshared.
- **Adopt** compares the base, chosen edits and current Work by target. Publish all affected Work together or leave it untouched with editable conflicts. Preserve the fork. Existing single-route Restore remains a distinct explicit Work edit. **Apply** resolves current native targets, checks the result inside the write and records the outcome. **Synchronize** is a separate command. Rehearsal IDs never address real writes.

## Consequences

History retains references to the evidence behind decisions, alternatives and actions independently of disposable caches and undo. Timeline joins them by ID with receipts and conversations. Original results remain inspectable when recalculation is impossible. General merging, reconstruction of arbitrary native edits and team replication remain future work.
