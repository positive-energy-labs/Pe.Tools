# 0075. A design alternative can be queried before it is built

Proposed 2026-12-17. Extends [model knowledge](0074-model-knowledge.md) and [the Timeline](0061-each-fact-has-one-owner-the-timeline-is-a-view.md). Clarifies [ADR 0030](0030-pea-first-goal-core-plan-statecell.md) rules 4, 5 and 9.

## Context

An engineer asks Pea to explore three layouts while the project keeps moving. A fan move can change a route, a calculation and a schedule together. The engineer needs to keep editing, compare the options offline and bring one back without losing intervening work. A sync tells us that an event occurred. It does not establish a parent revision, authorship or the reason for a change.

## Decision

- Keep two histories. **Observed reality** records openings, edits, sync outcomes and the evidence acquired for particular states. **Design intent** lives in Work. A named alternative forks from an immutable checkpoint, inherits unchanged inputs and records edits across related Work documents. Save its explicit design parent. Never infer physical ancestry from ordering.
- A view identifies its model evidence and exact Work revision set. Within an alternative, Pea, the web picture and Pods ask ordinary questions of that view by default. The underlying observed state remains selectable. Show dates, sources, missing coverage and which parts are sketches or rehearsed. Later evidence can enrich a known revision without rewriting what was known at decision time.
- A **rehearsal** runs a specified recipe in Revit, reads the consequences and rolls back. Bind its output to the actual input model, materialized Work revisions, script content and requested reads. Retain observations of the affected area and engineering systems. Changed IDs help find effects but cannot certify completeness. A proposal can contain sketches beyond the rehearsed part. Apply each change once.
- Only a confirmed rehearsal earns “checked in Revit” for the facts actually checked. Keep its evidence outside every real-document lookup, even after restart. Uncertain restoration is an incident, never a successful rehearsal. Preserve the no-borrow rule. External script effects require separate handling.
- **Adopt** reconciles the chosen changes against current Work in one operation. Keep conflicts editable. This copies intent into existing Work, preserving the standalone fork. **Apply** resolves current native targets, checks the result inside the write and records the outcome. **Synchronize** remains a separate human decision. Rehearsal IDs never address real writes.

## Consequences

Share immutable bytes across views. Retain the evidence behind decisions, named alternatives and actions independently of disposable acceleration data. Timeline joins these references, including gaps and links to the original conversations. A stored result remains inspectable even when its recipe cannot be rerun. General merging, reconstruction of arbitrary native edits and team replication remain future work.
