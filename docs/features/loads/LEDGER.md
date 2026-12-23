# loads ledger

A residential load engine that follows ANSI/ACCA 2 Manual J, 8th edition, Version 2.50, closely enough for ACCA to approve it. It is not calculating loads from a house alone yet: the table lookups wait for the book.

## Decided

- 2026-12-23, owner: the engine is TypeScript. C# Pods do not need to call it in-process.
- 2026-12-23, owner: ACCA's printed tables stay out of this public repo. The engine takes rates as an argument, so nothing in `ts/products/loads` holds a table.
- 2026-12-23, owner: build our own engine and keep it replaceable. Everything else meets it through [house.ts](../../../ts/products/loads/contract/src/house.ts) and [report.ts](../../../ts/products/loads/contract/src/report.ts).
- 2026-12-23: two steps. The first turns tables into a rate for each surface and window. The second, [assemble.ts](../../../ts/products/loads/domain/src/assemble.ts), multiplies and adds in Form J1 order. Only the first needs the book.
- 2026-12-23: the engine never fills in a missing input. Defaults belong to the caller, because Manual J requires the report to show each one that was changed.
- 2026-12-23: follow the book where better physics disagrees, since approval compares line by line.
- 2026-12-23, re-openable: the glass excursion is added after duct gain, as Form J1 prints it. The national lab's engine adds it before. Settle from §14.
- 2026-12-23, re-openable: a garage wall does not count as exposed wall when infiltration is shared between rooms. The lab agrees.
- 2026-12-23, re-openable: latent duct gain is shared between rooms by floor area. No source was found for this.
- 2026-12-23: OpenStudio-HPXML is a program to compare against, never a source to port. It fits curves where Manual J has tables.
- 2026-12-23: the table files keep each value as printed, even where a rule shows a misprint, because approval compares against the book. [manual_j_tables.py](../../../tools/loads/manual_j_tables.py) builds and checks them, and each file lists its doubtful places under `suspect`.
- 2026-12-23: Walker, Cobb and Bell are held back as a final exam. Never print or commit their expected loads.

## Tried & rejected

- 2026-12-23, ASHRAE 140 as the proof: it tests hourly simulation, not Manual J.
- 2026-12-23, one rate for a whole basement wall: the part above grade is a sunlit wall, the part below is soil, and the part above can face a garage. The lab comparison was wrong by up to 800 Btu/h until the format split them.

## Owed

- Everything that reads a table: glass, walls, ceilings, floors, below-grade, simplified infiltration, ducts. Needs the 2016 book.
- `roof.material`, `massGroup`, `leakage` and the crawlspace fields are named from second-hand sources. Check them against Tables 4A, 4B and 7.
- The pressure adjustment is checked by hand and against the lab only where it gives zero. No example house has a non-zero unbalanced case.
- Heat recovery: two example houses differ from the lab because it derives an effectiveness from the published rating. Ask ACCA which rating applies.
- Run the comparison on Walker, Cobb and Bell once, after the table step is finished.
- A Revit read that fills the house format, replacing `buildRhvacInsert` and its fixed U-values.
