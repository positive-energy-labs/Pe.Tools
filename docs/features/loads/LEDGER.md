# loads ledger

A residential load engine that follows ANSI/ACCA 2 Manual J, 8th edition, Version 2.50, closely enough for ACCA to approve it. It does not calculate loads from a house alone yet: the step that reads the tables is not built.

## Decided

- 2026-12-23, owner: the engine is TypeScript. C# Pods do not need to call it in-process.
- 2026-12-23, owner: ACCA's printed tables stay out of this public repo. The engine takes rates as an argument, so nothing in `ts/products/loads` holds a table.
- 2026-12-23, owner: build our own engine and keep it replaceable. Everything else meets it through [house.ts](../../../ts/products/loads/contract/src/house.ts) and [report.ts](../../../ts/products/loads/contract/src/report.ts).
- 2026-12-23: two steps. The first turns tables into a rate for each surface and window. The second, [assemble.ts](../../../ts/products/loads/domain/src/assemble.ts), multiplies and adds in Form J1 order. Only the first needs the tables.
- 2026-12-23: the engine never fills in a missing input. Defaults belong to the caller, because Manual J requires the report to show each one that was changed.
- 2026-12-23: follow the book where better physics disagrees, since approval compares line by line.
- 2026-12-23, from the book: the glass excursion goes on line 20, after duct gain (§11-4, and the Smith house). The national lab's engine adds it before. The limit is 1.3 times the mean of the hourly curve, which is what Smith's printed answer uses; the text of §11 reads differently. Ask ACCA.
- 2026-12-23, inferred from Fig 11-1: a room in a zoned system keeps average glass on line 6 and puts the rest of its peak on line 20, so ducts multiply only the average. The book prints no worked example. Ask ACCA.
- 2026-12-23, from the book: a garage wall is exposed wall when infiltration is shared, unless the garage door is open only minutes a day (Table 5 note 9). The lab leaves garage walls out.
- 2026-12-23, from the book: rooms carry no latent duct load (§6-10). Only the system does.
- 2026-12-23, from the book: a negative latent total is printed as it is, and counts as zero only for choosing equipment (N-6).
- 2026-12-23, from the book: heat recovery uses the maker's published sensible effectiveness, separately for heating and cooling, and latent effectiveness for an ERV (N-6). The lab derives its own, which is why two example houses differ.
- 2026-12-23: a target ACH50 is not an input. The book bans raw blower-door air changes, and the conversion is in an appendix we do not have.
- 2026-12-23: OpenStudio-HPXML is a program to compare against, never a source to port. It fits curves where Manual J has tables.
- 2026-12-23: the table files keep each value as printed, even where a rule shows a misprint, because approval compares against the book. [manual_j_tables.py](../../../tools/loads/manual_j_tables.py) builds and checks them, and each file lists its doubtful places under `suspect`.
- 2026-12-23: Walker, Cobb and Bell are held back as a final exam. Never print or commit their expected loads.

## Tried & rejected

- 2026-12-23, ASHRAE 140 as the proof: it tests hourly simulation, not Manual J.
- 2026-12-23, one rate for a whole basement wall: the part above grade is a sunlit wall, the part below is soil, and the part above can face a garage. The lab comparison was wrong by up to 800 Btu/h until the format split them.

## Owed

- Everything that reads a table: glass, walls, ceilings, floors, below-grade, simplified infiltration, ducts.
- The pressure adjustment is checked by hand and against the lab only where it gives zero. No example house has a non-zero unbalanced case.
- Not in the format yet: glass block, light reflected from the ground, an October check for south glass, plants and the kitchen-and-laundry scenarios as their own lines, and which defaults were changed.
- Ask ACCA: the area of a dome skylight, the line for outdoor air supplied straight to rooms, and line 20 for zoned rooms.
- Run the comparison on Walker, Cobb and Bell once, after the table step is finished.
- A Revit read that fills the house format, replacing `buildRhvacInsert` and its fixed U-values.
