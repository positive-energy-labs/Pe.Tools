---
name: hydronic
description: Size one hydronic piping tree against velocity/friction limits and apply diameters. Assumes 60 °C water and commercial steel pipe only (not copper/glycol); pipe friction only, not for pump selection, fittings, loops, ducts, or sanitary/gravity.
---

# Hydronic

- `page:@hydronic/pages/sizing` reads one piping system, sizes it and publishes two readings for each pipe: `hydronic.pipe-demand` (flow, smallest diameter that fits) and `hydronic.pipe-sizing` (diameter in the model, diameter it was sized at, velocity, friction and a result in words).
- Limits are the settings `maxVelocity` (m/s) and `maxFriction` (Pa/m). They have no default and the Page sizes nothing until both are set: they come from the firm or the person, so ask for them and never propose values. The chosen diameter is the per-pipe Work value `chosen` (mm). Edit them as shared Work. Choose only a size the pipe comes in; the Page lists them.
- `script:@hydronic/pages/sizing/Heal.cs` takes `{ edits: [{ uniqueId, expected, diameter }] }` in mm and answers `{ rows: [{ uniqueId, name, before, after }] }`. `expected` is the diameter last read. One pipe that is missing or changed refuses the whole set. Run it only when the person asks to apply.
- Recording a choice for the team is the person's press on the Page, with their reason. The Page keeps the pipe's demand with it and says Needs review when that changes.
- Water at 60 °C and commercial steel are fixed. Pump head is pipe friction along a tree: it leaves out fittings and equipment.
