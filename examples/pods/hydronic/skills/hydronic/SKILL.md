---
name: hydronic
description: Size the pipes of one hydronic piping system against velocity and friction limits with the Hydronic Pod, and apply the chosen diameters. Not for ducts, sanitary or gravity piping, pump selection or looped networks.
---

# Hydronic

- `page:@hydronic/pages/sizing` reads one piping system, sizes it and publishes `hydronic.pipe-sizing`: flow, diameter in the model, smallest diameter that fits, diameter it was sized at, velocity, friction and a result in words for each pipe.
- Limits are the settings `maxVelocity` (m/s) and `maxFriction` (Pa/m). The chosen diameter is the per-pipe Work value `chosen` (mm). Edit them as shared Work. Choose only a size the pipe comes in; the Page lists them.
- `script:@hydronic/pages/sizing/Heal.cs` takes `{ edits: [{ uniqueId, expected, diameter }] }` in mm and answers `{ rows: [{ uniqueId, name, before, after }] }`. `expected` is the diameter last read. One pipe that is missing or changed refuses the whole set. Run it only when the person asks to apply.
- Recording a choice for the team is the person's press on the Page, with their reason.
- Water at 60 °C and commercial steel are fixed. Pump head is pipe friction along a tree: it leaves out fittings and equipment.
