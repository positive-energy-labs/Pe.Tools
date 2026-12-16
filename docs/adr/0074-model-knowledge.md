# 0074. Space, read reuse and model history share observations

Proposed 2026-12-16. Revises [ADR 0061](0061-each-fact-has-one-owner-the-timeline-is-a-view.md) decisions 4–6 on adoption.

## Context

Moving a duct six inches usually changes the question while leaving most inputs useful. Adding an obstacle in previously empty space invalidates a route without touching any element the route saw. Both cases require knowing what area was inspected and when.

## Decision

- The **Revit SDK** owns native model identity, openings, link lifetimes and ordered change evidence. Fix missing guarantees there. Keep [document address](0060-a-document-is-addressed-by-its-key.md), source, opening, revision and placement distinct. Unsaved edits can share an element version.
- **Domain libraries** record observed content separately from searched scope, rules and omissions. An inspected empty area counts. A crop, visual approximation or missing link cannot prove clearance. Keep source geometry separate from placement. Compare entrants, departures and changed dependencies against the question. Distinguish possible impact, confirmed differences and gaps.
- **Pea and the web picture** can explore dated observations, even offline where covered. Refresh relevant cheap gaps. Preserve hand edits. One portable geometry engine serves exploration, replay and Placement. Revit verifies live conditions at each mutation.
- **The host** publishes immutable inputs under [its existing storage boundary](0072-portable-effect-host-core.md). Bound disposable caches independently of retained evidence. A missing interval permits wider refresh or an older dated answer. Never silently combine incompatible revisions.
- **Timeline** joins existing facts by ID. Each workshared sync has its own identity and outcome, even for identical content or failed capture. Compare retained physical inventories. Preserve gaps. Neither ancestry nor edit authorship follows from a sync.

## Consequences

Deliver personal storage first. Shared project identity survives machine boundaries. Retain consequential receipts and apply identified current rules on replay. Archive retrieval and team replication can follow. A lightweight geometry process works with Revit closed. Only a separate Revit can do additional native acquisition, and only the original opening sees unsaved edits.
