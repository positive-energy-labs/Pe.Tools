# Portable MEP families map

**20 Dec 2026 · PLANNING ONLY · Owner explicitly paused launch.** No workers, Revit runs or publication authorized by this map. Baseline `main` at `388afe070`. The earlier Linux preflight passed without launching. Refresh the baseline and staffing at the eventual start.

**Goal** — A designer can take any accepted family, select the right product, place it in a new PE project, connect it, check access, tag it and get a trustworthy schedule without repairs. The editable `family.json` and its declared dependencies reproduce the result. The RFA is disposable.

| Whole effort | Last verified position | Next evidence needed |
|---|---|---|
| Reach | **Unknown**. 72 projects with schedule rows, 22 cached project models with no project keys, two templates. Samples overlap by an unknown amount. | Match actual placements to projects, intended products and editions. Publish the denominator and unresolved cases. |
| Library | **0 accepted** under the new bar. Three staged experiments, two shared Commercial Aire families and an HCB regression case. | First clean end-to-end handoff, then repeat for every supported selection. |
| Engine | November build changes merged at `d1dd770ea`. Catalog experiment `2e3177eef` remains separate. | Reproduce failures on current code. Prove authored presets and nested content reach Revit intact. |
| Largest risk | The workbench lives in ignored Windows files. Project data and inherited standards can both mislead. | Preserve sources before any rebuild. Resolve high-impact assumptions before multiplying them across the library. |

**Decisions still open** — How PE fills electrical fields when the source only specifies operating current, what evidence makes an estimated service zone acceptable, and how to count partly supported product lines. Continue independent research after launch. Keep disputed selections out of the accepted total.

**Why these first families** — In the 22 cached models, the Aprilaire chassis appeared in 19, Fantech LD in 18, Aprilaire end discharge in 17 and the three Price LBP15A roles collectively in 17. Those are placed family names before identity reconciliation. Price alone accounts for 2,099 placements. Pooling quantities would obscure less frequent but consequential equipment. Electrical has no rows in the harvested PDF schedules and needs explicit model research.

## Nouns and invariants

- **Placement** records what a designer actually put in a model. Keep the Revit family/type and the intended product separate. A project can reuse another brand's shell. Record evidence, conflicting clues and confidence. Do not infer the product from a family name alone.
- **Eligible use** needs a portability benefit such as repeated selection, bespoke parameters, schedules, tags, connectors, variants or spatial coordination. Keep PE grilles, registers and diffusers (GRDs) and plumbing fixtures (PFixes). Generally exclude plain shapes, annotation, routing stock, placeholders and internal helpers. Record the reason and what would reverse each exclusion.
- **Coverage** targets 80% within each discipline. Proposed primary measure is distinct project × intended product line uses with all observed required variants accepted, divided by eligible uses. Also report placed quantities and high-consequence gaps. Show unresolved uses separately and the result if all are uncovered. Never improve the score by dropping unknowns, splitting RFAs or repeating issue sets.
- **Time window** is the past two years. Proposed first freeze is 2024-12-20 through 2026-12-20 by dated project activity or submission, with a recorded cutoff and source. A model's Revit year does not date its use. Deduplicate project copies and revisions. Report inaccessible projects and missing disciplines. Count placed uses only. Schedules help identify and reconcile them.
- **Accepted** applies to a named set of supported selections, dependencies and years. A staged family, passing build, rendered view or pre-existing shared RFA earns no coverage alone. An omitted selection remains visible. Separate acceptance from publication.
- **Evidence** — See [the owner rulings and worked cases](PORTABLE-FAMILY-EVIDENCE.md) before authoring. The [family ledger](LEDGER.md) owns durable decisions. Recheck concessions made for a particular deadline.

## Ordered deletable slices

Order expresses dependencies. After launch, research and drafting can run alongside pipeline work. A blocked product does not stall unrelated products. The first waves should produce usable families, not just infrastructure.

| Wave / slice | State and reason | What could disprove success | Observe |
|---|---|---|---|
| 0A · Preserve and rank | Pending. The old score counted loaded families and duplicated some placements. | Restore the privately preserved inputs and rerun the count. Three Aprilaire size matches must not triple one chassis population. Trace a repurposed shell and an unresolved placement. | `.artifacts/equipment-workbench/{raw,tools,corpus.db,report,catalogs-staging}`, especially `tools/build_corpus_db.py` |
| 0B · Establish standards | Pending. Check real custom families, legacy designer requests, schedule fields and tag bindings before adopting the five draft presets. | A formula uses the wrong quantity, dimensions change per instance without cause, or a real PE tag or schedule loses a required value. | `pe-standards/settings/`, both Pod tiers, PE library paths in [evidence](PORTABLE-FAMILY-EVIDENCE.md), `dotnet/Pe.Shared.RevitData/` |
| 0C · Rebuild from the package | Pending. Reassess the catalog experiment against current main. | A clean product home needs a hand-composed file, author-local dependency, generator or post-build repair. Change a dependency and check that stale proof is invalidated. | `feat/catalogs-shape-a`, `dotnet/Pe.App/Host/FamilyFoundryBridgeOps.cs`, `dotnet/Pe.Revit.FamilyFoundry/Apply/`, `ts/packages/product-catalog/` |
| 0D · Verify saved results | Pending. Capture one full journey and one known failure before scaling. | Frozen connectors, wrong first/last type, invisible but exposed connector, wrong host, misplaced service zone or empty schedule field passes unnoticed. | `dotnet/Pe.App/Host/FamilyVerifyBridgeOps.cs`, `tools/acceptance.py`, saved family and new project in each tested year |
| 1A · Passive equipment | LD staged. Aprilaire 2216/2416/2516 chassis pending. Frequent, bounded first handoffs. | Route through both ends, change size and reconnect. Reject phantom power, swapped ends, wrong envelope or missing filter pull. | `catalogs-staging/fantech-ld/`, filter product guide, PE duct silencer and filter schedules |
| 1B · Powered equipment | Aprilaire E-Series end discharge staged. Top discharge outstanding. | Validate every model including E080, drain and electrical values, field options and actual access paths. Check left and right alternatives independently. | `catalogs-staging/aprilaire-e-series/`, installation manual pp. 6–9, PE dehumidifier schedule |
| 1C · Air terminals | Price LBP15A supply blocked on intended host. Return and exhaust outstanding. PE GRD is a first-wave reference and maintenance target. | Place on intended faces, check neck axes and airflow, rotate, change sizes and read the actual tag and schedule. A level-based substitution fails this test. | `catalogs-staging/price-lbp/`, PE GRD archive, final variants, tag and custom profile |
| 1D · Custom plumbing | Pending. Establish one representative PE fixture first, then maintain the rest. | Rotate components independently. Connect to the placed host, flex rough-ins and check tags, visibility and schedule values. | PE PFix library, groups, custom profiles and [bath evidence](BATH-NESTED-GEOMETRY.md) |
| 2 · Expand proven patterns | Queued. Fantech MUAH and prioAir, Broan AI, D'mand pumps, Greenheck ESD, Commercial Aire pair. | Try electrical variants, multiple air paths, pipe routing, louver hosting and moving discharge. Recheck previously omitted options and clearances. | Each package's source pages, real PE schedules, `Pods/cap-air-handlers/` |
| 3+ · Complex selections and omissions | Queued. Mitsubishi PVA/SVZ/PUZ/SUZ, Voltex, SANCO₂, Fantech MUAS, Magic Aire HCB, eligible electrical equipment. Reorder using corrected placement evidence. | A model change silently alters a rating, a pairing is impossible, or an accessory leaves a live port. Inspect uncovered high-impact uses even above 80%. | Manufacturer selection data, HCB comparison, placement inventory and proof records by discipline |

### What every family must demonstrate

1. Identify the supported selections and real use cases. Source the values, differentiate PE rules and resolve conflicts. Mark unsupported variants explicitly.
2. From a clean home, build through the same Pea path a colleague will use. Reopen the saved output. Compare every type's values, formulas, units, identity and shared bindings against expectations independent of the generated file.
3. Flex every supported configuration and meaningful toggle combination, including transitions back. Measure occupied and service volumes, connector position, size, axes, system, direction and driving parameters. Look for leftovers. Use views to explain discrepancies.
4. In a disposable PE project, place on the intended host, rotate, route or circuit as applicable, change type and verify actual tags and schedules. Check two instances for accidental cross-instance changes. Optional replacement probes use copies and never supply expected values.
5. Develop in 2025/2026. Require clean 2023–2026 results for portable acceptance. An independent evaluator compares the saved results with sources, PE decisions and the designer journey. Hold material unknowns. Record limitations and supported variants alongside the result.

### How to resume and report

At each wave boundary, before long unattended steps and after a changed ruling, update the summary above and append a dated decision below. Keep the last verified result visible across interruptions. Show deltas since the last checkpoint, affected families, regressions, what is consuming time and the next falsifiable step. A count without eligible scope and evidence is incomplete.

- **Checkpoint history** — Append one short dated entry per wave with base and tip, merged versus still on branches, counts by stage, coverage by discipline, new exclusions and deferrals with reasons, evidence and next decision. Preserve the old denominator when a scope change moves the percentage. Compare like-for-like progress as well. On resume reconcile the latest entry with Git and the private evidence before assigning work.
- **Progress stages** — Identified → sourced → authored → built → project-tested → accepted. Record which years have passed each step. Mark blocked, deferred, excluded or invalidated separately with the last proven stage. Track publication separately. One product may have several independently qualified selections.
- **One row per family and supported variant set** in the private inventory. Record identity, discipline, uses, owner, current stage, years proved, latest failure, evidence link, next action and last update. For a deferral or exclusion, include reason, consequence and revisit trigger. Preserve prior results when a new revision invalidates them.
- **Run evidence** after launch belongs under `.artifacts/runs/<run>-<yyyymmdd>/`. `ROWS.md` records proof with spec and dependency revisions, code SHA, Revit year, controlled session, command, expected versus observed result and evidence path. `BACKLOG.md` tracks faults. `OWNER-QUEUE.md` records decisions needed, default and impact. Reference these from checkpoints. Keep client files, raw transcripts and product data out of git.
- **Execution proposal** — Linux workbench coordinates disjoint Astra authors and engine work, Neon research and independent evaluation. One coordinated Windows driver uses controlled Revit sessions. Reproduce before changing the engine. Fix the lowest shared cause, rerun the failing case and affected earlier families. Continue independent work when one case is held. No production project edits or automatic firm publication.

## Deletion criteria

Close only when the agreed per-discipline targets and residuals are traceable, each accepted package carries reproducible evidence, and deferred work has a reason, owner and revisit condition. Preserve the final inventory, milestone history and proof outside disposable run folders. Move lasting rulings and remaining gaps to the ledger before removing this map.

## Risk tier per surface

| Priority | Surface | Response |
|---|---|---|
| Highest | Misidentified equipment, wrong ratings, service collisions, misleading schedules, stale proof | Hold affected selections and dependent claims. Investigate before propagation. |
| High | Shared presets, schema, engine or nested component changes | Identify affected families and rerun them. Obtain non-author review for public contracts, data-loss paths or installed surfaces. |
| Routine | Isolated research, staging and reversible family edits | Checkpoint and continue. Record judgment calls. |
| Deferred | Replacement automation, historical backfill beyond two years, decorative detail, family UI | Reopen for a demonstrated need. None blocks new-placement acceptance. |

## Decision log

| Date | Change and reason | Consequence |
|---|---|---|
| 2026-10-06–07 | HCB inspection exposed mirrored controls, misplaced stubs, changing table letters and a type-value leak. | Inspect both family and placed states. Retain HCB as a regression case. |
| 2026-11-23–24 | Commercial Aire deadline drove moving connectors, independent stubs, type restoration and spec-only builds. | Engine changes merged. The delivered scope and estimates still need requalification. |
| 2026-12-14 | Census, staged packages and catalog experiment established feasibility. | Keep prior evidence, correct ranking and prove the actual distribution path. |
| 2026-12-20 | Owner narrowed scope to recent placements and new work, elevated custom families and precise access, rejected replacement as a gate. | Prioritize source integrity and usable selections. Launch remains paused by owner. |
