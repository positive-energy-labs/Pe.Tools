# loads ledger

A residential load engine that follows ANSI/ACCA 2 Manual J, 8th edition, Version 2.50, closely enough for ACCA to approve it. Given a house and a copy of the tables, it calculates every load on Form J1. The tables are not in this repo.

## Decided

- 2026-12-23, owner: the engine is TypeScript. C# Pods do not need to call it in-process.
- 2026-12-23, owner: ACCA's printed tables stay out of this public repo. The engine takes rates as an argument, so nothing in `ts/products/loads` holds a table.
- 2026-12-23, owner: the Pod that compares an `.r10` with RHVAC lives in a private repository, tables included, and goes to one tester by hand.
- 2026-12-24, owner: that repository also holds the only copy of the book, tables, lab answers, final exam and research. Its downloaded ZIP is cut down to the page, so the tester does not receive the book.
- 2026-12-23, owner: build our own engine and keep it replaceable. Everything else meets it through [house.ts](../../../ts/products/loads/contract/src/house.ts) and [report.ts](../../../ts/products/loads/contract/src/report.ts).
- 2026-12-23: two steps. The first turns tables into a rate for each surface and window. The second, [assemble.ts](../../../ts/products/loads/domain/src/assemble.ts), multiplies and adds in Form J1 order. Only the first, [rate-house.ts](../../../ts/products/loads/domain/src/rate-house.ts), needs the tables, in the shape of [tables.ts](../../../ts/products/loads/domain/src/tables.ts).
- 2026-12-23: the engine never fills in a missing input. Defaults belong to the caller, because Manual J requires the report to show each one that was changed.
- 2026-12-23: follow the book where better physics disagrees, since approval compares line by line.
- 2026-12-23, from the book: the glass excursion goes on line 20, after duct gain (§11-4, and the Smith house). The national lab's engine adds it before. The limit is 1.3 times the mean of the hourly curve, which is what Smith's printed answer uses; the text of §11 reads differently. Ask ACCA.
- 2026-12-23, inferred from Fig 11-1: a room in a zoned system keeps average glass on line 6 and puts the rest of its peak on line 20, so ducts multiply only the average. The book prints no worked example. Ask ACCA.
- 2026-12-23, from the book: a garage wall is exposed wall when infiltration is shared, unless the garage door is open only minutes a day (Table 5 note 9). The lab leaves garage walls out.
- 2026-12-23, from the book: rooms carry no latent duct load (§6-10). Only the system does.
- 2026-12-23, from the book: a negative latent total is printed as it is, and counts as zero only for choosing equipment (N-6).
- 2026-12-23, from the book: heat recovery uses the maker's published sensible effectiveness, separately for heating and cooling, and latent effectiveness for an ERV (N-6). The lab derives its own, which is why two example houses differ.
- 2026-12-23, found by checking all 246 rows: the cooling difference for a wall or ceiling is one base value (a 20 °F design difference and a medium daily range) plus the change in design difference, plus 4 for a low daily range or less 5 for a high one. One number per construction replaces a table, and `manual_j_tables.py engine` stops if a row ever breaks the rule.
- 2026-12-23, found by checking Table 19: the temperature under a floor over a closed crawlspace or basement is a heat balance between the floor and the space's walls, so the engine calculates it. A few printed cells look like misprints and differ.
- 2026-12-23, from the book: a room's peak sun needs the hour-by-hour outdoor temperature as well as the hour-by-hour sun. Without the temperature the whole-house excursion comes out as zero.
- 2026-12-23, from the book: latitude is interpolated. The printed houses read the nearest column, so the test on Smith sets the latitude to that column.
- 2026-12-23: a slab is one kind of surface. Its depth decides whether it loses heat by its edge or its area.
- 2026-12-23, inferred, ask ACCA: slab insulation shallower or narrower than the smallest printed size gets no credit; duct insulation over the largest printed R counts as that R; a basement slab wider than the table uses its last column; an attic fan gets no credit under a tile roof.
- 2026-12-23, after an outside review: a French door is an ordinary window here. Its Table 2A or rated U-value and SHGC already count the wide frame, so the book's 0.70 factor belongs only to the abridged method.
- 2026-12-23, after an outside review: the caller says when a unit cools one room (`unit-for-one-room`), which sizes it by that room's peak hour (§11-22). The engine cannot tell this from a house entered as one block.
- 2026-12-23: infiltration from Table 5A and 5B is read in the printed steps. §3-1 names floor area as something to interpolate, but the book's own houses and the national lab read the steps, and Vatilo would move by 18%. Ask ACCA.
- 2026-12-23, from the book: duct tables use their 1,000 sq ft column for anything smaller (§23-7), and go past their last column for anything larger.
- 2026-12-23, from the book: a deck's cooling difference uses the row at or below its insulation (§5-3g). A 3-inch cement-fiber deck uses the same values as R-5.
- 2026-12-23, inferred, ask ACCA: a fireplace adds the same heating airflow to a leakage-area estimate as to Table 5A.
- 2026-12-23, inferred: a basement window larger than the wall above grade sits in a window well, so the rest of its area comes out of the buried wall.
- 2026-12-23: a target ACH50 is not an input. The book bans raw blower-door air changes, and the conversion is in an appendix we do not have.
- 2026-12-23: OpenStudio-HPXML is a program to compare against, never a source to port. It fits curves where Manual J has tables.
- 2026-12-23: the table files keep each value as printed, even where a rule shows a misprint, because approval compares against the book. [manual_j_tables.py](../../../tools/loads/manual_j_tables.py) builds and checks them, and each file lists its doubtful places under `suspect`.
- 2026-12-23, final exam: Walker, Cobb and Bell stayed unopened until the engine was finished, then ran once on `bfba5b127c`. Every whole-house total landed within 3.5% of the book. Never commit their printed loads.
- 2026-12-23, why single lines of those three houses differ: the book reads the nearest table column where we interpolate, reads one infiltration column too far, and swaps Cobb's two duct factors between Worksheet G and Form J1. Cobb's printed room heating loads also do not add up to its total. Bell's glass excursion and three of its room cooling loads are unexplained; the lab agrees with us on all four.
- 2026-12-23, the exam found one missing input: a builder's own measured air changes, now `known-air-changes`.
- 2026-12-23, checked against the three printed houses the engine was built with (Smith, Vatilo, Victor): each load we could compare is within 5% or 50 Btu/h of the book, and totals are within 1%. Smith's worst line is peak sun for the whole house, 8% low; its rec room matches exactly. Smith's ventilation and humidification are not independent, because their inputs were worked back from the printed answer. Vatilo's and Victor's window cooling is not compared, because Table 3A is missing from our copy.
- 2026-12-23, checked against 39 lab houses with our own rates: 86 of 4,611 values differ by more than 5% and 50 Btu/h. Most come from places where we follow the book and the lab does not: basement-slab U, the slab under a radiant floor, partition walls to a crawlspace, the inside-shade row, heat recovery, duct interpolation and balanced ventilation. Seven come from Cobb's hallway, whose temperature the file does not give.
- 2026-12-23, checked against ten real RHVAC jobs (about 200 systems): once leakage sharing and heat per person are set aside, eight whole jobs are within 1.1% for heating, sensible and latent. `project-i-core` is 7% off in sensible because its windows were changed after RHVAC last calculated it: with the old window values nearly every system matches. `project-f` is 3% off in sensible, from skylight shades and how the shade row is chosen.
- 2026-12-23, why single systems still differ from RHVAC: it shares leakage by room volume and drops the share that is below grade, and we share by exposed wall area (§3-19, §4, §5). `project-a` heating is 8% higher here for that reason, and one of its rooms is 75% higher. The book states the rule for rooms on one system; using it between systems is our reading. Ask ACCA.
- 2026-12-23, found in `project-a`: one hourly shade-line value from the lab is wrong (north-west glass, 40° latitude, last hours of the day: 0.0 where RHVAC and the neighbouring rows give 0.1). `from-lab/corrections.json` in the private tables fixes it, and `manual_j_tables.py engine` stops if the lab's value ever changes. Check it in the printed Table A11-7.
- 2026-12-23: an `.r10` list drops trailing default values, not repeated ones, so a missing entry is the field's default. Reading it as "same as the last" multiplied windows.
- No printed or lab house covers bay or garden windows entered as such, domes, sunrooms, encapsulated attics, most exposed-beam roofs, ducts in risers, or light-coloured walls. Walker covers a sun screen and an unbalanced fan. An outside reviewer compared our handling of these with the book on 2026-12-23, and made-up tables check the arithmetic for some.
- 2026-12-24: an engineer's load report is the reading `loads.report`, a separate type from the engine's `LoadReport`. It is cited by the file's SHA-256 and keeps RHVAC's own field names. RHVAC stores supply airflow and internal loads per room, but heating and cooling loads only per system, so the reading has no Btu/h result per room. An engineer still has to say what `CFMSupplyActual` means.
- 2026-12-24: which report a model uses is one recorded decision for the project, so every computer reads the same bytes from the project folder. `loads.systems` keys a system by `Identifier`, but a room's `SystemNumber` is the system's `Number`: joining on `Identifier` still finds most rooms, on the wrong systems. An equipment capacity of 0 means none was entered, so it is missing, not zero. Design temperatures repeat on every system row because a decision can only be checked against row values. All four private reports we read hold no entered capacity, so the unit of those fields is unproven.
- 2026-12-24: calculated loads are the reading `loads.calculated`, never a mode of `loads.systems`. It uses the same field names, so a consumer can take either by name, and carries `origin`, the tables file's SHA-256 and "not ACCA approved" in every system's label. It runs only where the firm's `Settings/loads.json` names its own tables file in `manualJTables`, and refuses otherwise. The house it calculates is one recorded decision for the project, like the load report, so every computer calculates the same house. The step-by-step trace stays out of the answer because it holds table values. A changed tables file at the same path shows up the next time the reading is taken, since nothing watches that file.
- 2026-12-24: the building's heating load is the sum of its systems, and its net cooling load the sum of their sensible and latent loads. RHVAC's saved totals follow the same rule in all four private reports.

## Tried & rejected

- 2026-12-23, ASHRAE 140 as the proof: it tests hourly simulation, not Manual J.
- 2026-12-23, one rate for a whole basement wall: the part above grade is a sunlit wall, the part below is soil, and the part above can face a garage. The lab comparison was wrong by up to 800 Btu/h until the format split them.
- 2026-12-23, comparing our rates with the lab's before checking the lab's inputs: 1,355 of 4,377 values differed, nearly all because the converter guessed inputs the lab had not written out, such as wall group and colour. [hpxml_house.py](../../../tools/loads/hpxml_house.py) now takes them from the lab.

## Owed

- Nothing prints a Form J1 report, and the only way to enter a house is an `.r10`. ACCA reviews finished software, including its report and its defaults, so an engine alone cannot be submitted.
- Not in the format yet: glass block, blinds sealed between panes, the 1.15 factor for slab insulation that soaks up water, light reflected from the ground, an October check for south glass, plants and the kitchen-and-laundry scenarios as their own lines, and which defaults were changed.
- Ask ACCA: the area of a dome skylight, the line for outdoor air supplied straight to rooms, and line 20 for zoned rooms.
- RHVAC picks the inside-shade row by the glazing type typed on the window; the engine picks the row nearest in SHGC. This moves shaded-glass systems by 1 to 5%.
- Unexplained against RHVAC: `project-a` systems with north-east glass under a deep overhang (+9% sensible) and glass in partition walls (-5%).
- An engineer's test of the private Pod that opens an `.r10` and shows both sets of loads.
- A Revit read that fills the house format, replacing `buildRhvacInsert` and its fixed U-values.
