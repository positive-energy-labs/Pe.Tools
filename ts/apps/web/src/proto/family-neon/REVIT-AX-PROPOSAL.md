# Family Foundry — Revit, Host & Pea AX Contract Proposal

> Cleanroom proposal accompanying `/proto-family-neon` (Variants A–D).
> Base commit: `main` (`1893a46cb`). Existing C# Family Foundry ops were treated as cleanroom redesign inputs, not sacred constraints.

---

## 1. Architectural Recommendation: Subject Split & One Engine

Across the four prototype structures explored in `/proto-family-neon`:

| Aspect                | Recommendation                                                                                                                                                                                                                                                      | Why                                                                                                                                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Route split**       | **Two linked sibling routes** (`/family` for one `.rfa` + `/families` for loaded `.rvt` fleet), with one-click deep-link handoff (`Open in /family ↗`), borrowing **Variant D's causal blueprint** and **Variant C's Cut-Sheet Desk** as native modes of `/family`. | Single-family authoring (geometry, refPlanes, connectors, toggles, PDF bboxes) and project fleet hygiene (56 loaded families, disk-vs-project drift, batch migrator patches) have different subject nouns, different blast radii, and different Work documents (House Rule 4). |
| **Underlying engine** | **One shared Family Foundry C# core** (`Pe.Revit.FamilyFoundry`), exposed through **two distinct write tiers**: (1) a fast surgical value patch op for spreadsheet cells, and (2) the full declarative `plan → apply / build → verify` Foundry reconciler.          | Routing a single cell edit (`PE_E___Voltage = 208 V`) through a full geometry/refPlane rebuild is too slow and fragile for Excel-grade editing; conversely, connector wiring, toggles, shared GUIDs, and batch migrations _require_ plan-hashed reconciliation.                |
| **PDF provenance**    | **Sidecar provenance store** (`*.provenance.json` + Host Work overlay), never embedded inside `family.json`.                                                                                                                                                        | Keeps `family.json` deterministic and clean for `FamilyModelBuild.BuildAndSave` plan hashing while allowing LlamaParse bboxes, per-table letter collision maps (`p.6·A ≠ p.7·A`), and `cited / derived / estimated / ungrounded` badges to evolve independently.               |

---

## 2. Proposed C# `[Op("...")]` & DTO Surface

All operations target an explicit `SessionTarget` (document/family handle — no silent default session). Every mutating op is dry-run plannable with a deterministic `PlanHash` (SHA-256 over canonical target snapshot + patch intent) so stale writes are refused rather than silently overwriting Revit edits.

### 2.1 Single-Family Read, Surgical Edit & Foundry Build Ops

| Op Key                   | Subject                                                            | Touches                                                                       | Cost                     | Purpose                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `family.inspect`         | One open `.rfa` OR one loaded family in `.rvt` (by `FamilyHandle`) | Read-only                                                                     | Low                      | Captures canonical `FamilyModelDto` (`family.json` shape) **plus** live runtime metadata: `SnapshotHash`, `DiskSyncState`, parameter GUIDs/formulas/locks, connector wiring diagnostics, and toggle-dangling warnings.                                                                                                                                                                  |
| `family.values.patch`    | One open `.rfa` OR loaded family in `.rvt`                         | Parameter values & formulas only (no geometry/refPlane rebuild)               | Low (single transaction) | **Fast path for live cross-type spreadsheet editing.** Applies a batch of `{ typeName, paramName, value \| formula }` edits with per-cell refusal diagnostics (formula lock, read-only built-in, unit parse failure, snapshot drift).                                                                                                                                                   |
| `family.reconcile.plan`  | Open `.rfa`, `.rfa` on disk, or scratch build                      | Read-only (in-memory or temp doc)                                             | Medium                   | Computes deterministic `FamilyPlanDto` comparing current target against desired `FamilyModelSpec` (or `FamilyPatchSpec`): parameter adds/maps/removes, connector creations/rewires, refPlane/dimension/form deltas, `PlanHash`, and pre-flight refusals.                                                                                                                                |
| `family.reconcile.apply` | Open `.rfa` or target `.rfa` output path                           | Full family document (params, formulas, refPlanes, forms, nested, connectors) | High                     | Executes a previously planned `PlanHash` (refuses on `SnapshotHash` mismatch!). Supports both **in-place open-family reconcile** and **cleanroom `.rfa` build (`mode: "build"`)**, returning `FamilyApplyReceiptDto` with `Converged`, `Residue[]`, and output artifact path.                                                                                                           |
| `family.verify`          | Open `.rfa` or built `.rfa` path                                   | Read-only (uses managed temp host project internally)                         | Medium–High              | **Unifies `family.look` + `family.loadTest` + toggle sweep.** Renders orthographic/iso PNGs (`plan`, `front`, `side`, `iso`) across requested **toggle/type matrix permutations** (e.g., `Mixing Box = true/false`, `Discharge = 1..6`), runs host-project load test, checks dangling connectors / zero-size stubs / Revit regeneration warnings, and returns `FamilyVerifyReceiptDto`. |

#### Key C# DTO Shapes (Single Family)

```csharp
public sealed record FamilyInspectRequest(
    FamilyTarget Target,              // OpenFamilyDoc | LoadedFamily(DocKey, FamilyName) | RfaFile(Path)
    bool IncludeGeometryGraph = true, // refPlanes, refLines, dimensions, forms, nested
    bool IncludeDiagnostics = true    // unwired connectors, toggle hazards, missing GUIDs
);

public sealed record FamilyInspectResponse(
    string SnapshotHash,
    string FamilyName,
    string Category,
    DiskSyncInfo DiskSync,            // Synced | ProjectOverride(DiskHash) | NoRfaOnDisk
    FamilyModelSpec Spec,             // Portable family.json model (exact build input)
    IReadOnlyList<ConnectorDiagnosticDto> ConnectorDiagnostics,
    IReadOnlyList<ParamLockDto> ParameterLocks
);

public sealed record FamilyValuesPatchRequest(
    FamilyTarget Target,
    string ExpectedSnapshotHash,
    IReadOnlyList<TypeCellMutation> Mutations, // (TypeName, ParamName, Value | Formula)
    bool DryRun = false
);

public sealed record FamilyValuesPatchResponse(
    bool Applied,
    string NewSnapshotHash,
    IReadOnlyList<CellApplyOutcome> Outcomes // Applied | Refused(Code, Reason, CurrentRevitValue)
);

public sealed record FamilyVerifyRequest(
    FamilyTarget Target,
    IReadOnlyList<string> TypesToCheck,
    IReadOnlyList<TogglePermutation> ToggleSweeps, // e.g. { "Mixing Box": false }, { "Discharge": 2 }
    bool RunLoadTest = true,
    string? HostTemplatePath = null
);

public sealed record FamilyVerifyResponse(
    bool Passed,
    IReadOnlyList<LookRenderArtifact> Views,       // ViewId, ToggleLabel, PngArtifactPath, Bounds
    IReadOnlyList<LoadTestFindingDto> Findings,    // Severity(Ok|Caution|Alarm), Subject, Summary, Detail
    IReadOnlyList<string> DanglingConnectors       // Connectors left active when host form visibility = false
);
```

### 2.2 Project-Wide Loaded Families & Batch Migrator Ops

| Op Key                   | Subject                                            | Touches                                    | Cost       | Purpose                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------- | ------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `families.census`        | Active `.rvt` project                              | Read-only                                  | Low        | Returns lightweight, fast census of every loaded family in the `.rvt`: category, family name, type count, placed instance count, `PE_*` shared param coverage %, electrical connector presence, standard formula compliance, `DiskSyncState` (`synced \| project-override \| no-rfa-on-disk`), and selected surgical columns (`Tag`, `Voltage`, `MCA`, `Poles`, `ApparentPower`, `AirFlow`). |
| `families.values.patch`  | N loaded families in `.rvt`                        | Project-loaded family type/instance values | Low–Medium | Surgical spreadsheet edit across multiple loaded families in one `.rvt` transaction group. Explicitly reports when an edit overrides a loaded family without mutating its `.rfa` on disk (`diskOverrideWarning`).                                                                                                                                                                            |
| `families.migrate.plan`  | N loaded families selected by `FamilySelectorSpec` | Read-only                                  | Medium     | Evaluates a declarative **`FamilyMigratorPatch`** (modern successor to `CmdFFMigrator` `HP.json`/`Fan.json`/`BASE.json`) against every matched loaded family. Returns per-family `PlanHash`, exact param adds/maps/formulas/connector actions, and explicit **per-family refusals** (e.g., nested formula lock, missing host face, drift).                                                   |
| `families.migrate.apply` | N loaded families with pinned `FamilyPlanHash[]`   | Edits & reloads matched families in `.rvt` | High       | Executes only families whose `SnapshotHash` still matches their planned `PlanHash` (drift-blocked families are skipped safely, never clobbered). Supports `SingleTransaction` per family, automatic reload into host `.rvt`, and returns a **`BatchConvergenceReceiptDto`** with `Converged[]`, `DriftBlocked[]`, `Refused[]`, and per-family `Residue[]`.                                   |

### 2.3 Reconciling `CmdFFMigrator` (`$include` / `HP.json` / `Fan.json`) into Modern `FamilyMigratorPatch`

The firm's real migrator recipes (`BASE.json`, `HP.json`, `Fan.json`) express five high-value standardization primitives that must survive cleanly without legacy C# sprawl:

1. **`select` (`FamilySelectorSpec`):** Categories, exact family names, regex/prefix patterns, placement condition (`placedOnly`), or compliance predicate (`missingElectricalConnector`, `sharedCoverage < 100`).
2. **`apsParams` (Resolved `$include` Sets):** Host resolves `@global/_shared-parameter-names/*` and `@global/_mapping-data/*` **before** sending to Revit (or caches resolved APS param definitions with GUIDs + `ForgeTypeId`), so Revit executes pure deterministic GUID bindings with zero network dependency inside the transaction.
3. **`mapSharedParams`:** Declarative `{ fromLegacyNames[], toSharedParam, preserveValues: true, deleteLegacyOnSuccess: true }`.
4. **`assignments` (`SetKnownParams`):** Explicit `{ parameter, kind: "Formula" | "Value", expression, overwriteExisting: boolean }` — natively expressing `PE_E___ApparentPower` and `PE_E___NumberOfPoles`.
5. **`connectors` & `hygiene`:** Declarative connector templates (`MakeElectricalConnector` wiring `NumberOfPoles`, `ApparentPower`, `Voltage`, `MinimumCircuitAmpacity` to `PE_E___*`), `cleanUnusedParams`, and `sortParams`.

### 2.4 Existing Ops to Delete or Merge (One Clean Path)

| Existing Op                                          | Action                                                                                                 | Replacement & Rationale                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `family.temporary.acquire`                           | **DELETE from public op surface**                                                                      | Temp `.rfa` creation/disposal is an internal custody concern of `Pe.Revit.FamilyFoundry`; `family.reconcile.apply(mode: "build")` and `family.verify` manage ephemeral temp documents internally and guarantee cleanup.   |
| `revit.catalog.loaded-families` + `families.capture` | **MERGE into `families.census` + `family.inspect`**                                                    | Two separate read shapes forced callers to guess which endpoint held parameter coverage vs. family catalog metadata. `families.census` serves the fleet table fast; `family.inspect` drills into one family.              |
| `family.look` + `family.loadTest`                    | **MERGE into `family.verify`**                                                                         | Engineers and Pea almost always need orthographic/toggle visual proof _and_ project load-test warnings together as one atomic gut-check receipt. Keep `views` and `runLoadTest` as optional flags inside `family.verify`. |
| `family.build` + `family.apply`                      | **MERGE into `family.reconcile.apply`**                                                                | Same reconciliation engine and receipt DTO (`Converged`, `Residue`, `PlanHash`); only the target differs (`OpenFamilyDoc` vs `NewRfaPath`).                                                                               |
| `families.plan` + `families.apply`                   | **RENAME / SHARPEN into `families.migrate.plan` / `families.migrate.apply` + `families.values.patch`** | Separating surgical cell editing (`families.values.patch`) from structural batch migration (`families.migrate.*`) eliminates accidental heavy family-reopen cycles during quick schedule fixes.                           |

---

## 3. Host Work, Stateless Reads & Cut-Sheet PDF Provenance Storage

### 3.1 Host Work & 7-Axis `StateCell` Mapping (ADR 0071)

- **Stateless Reads (`useRead`):** `family.inspect` and `families.census` are pure document-scoped reads cached by `(session, documentKey, familyHandle)`.
- **Host Work (`useWork`):** Two distinct Work schemas matching the two sibling routes:
  - **`FamilyWorkDoc` (`/family?target=...&family=...`):** Holds staged type/parameter cell edits, staged connector re-wirings, staged formula edits, and pending **Pea extraction proposals** — each cell stamped with `stagedBy: "human" | "pea"`, `baseSnapshotHash`, and `provenanceRef`.
  - **`FleetWorkDoc` (`/families?target=...`):** Holds surgical project-cell edits, active `FamilyMigratorPatch` draft, selected family cohort, and pinned per-family `PlanHash`es.
- **Explicit Drift Axes:**
  - `stagedDiffersFromModel`: Local Work (Human or Pea) differs from captured Revit value → **bold** (Human) or **pea green** (Pea).
  - `modelDrift`: Revit's live value changed _underneath_ staged Work since `SnapshotHash` → **`data-damage` alarm badge** showing Revit's current value, blocking silent apply until resolved or re-planned.
  - `diskDrift` (loaded project families only): Loaded family inside `.rvt` differs from `.rfa` file on disk (`synced | project-override | no-rfa-on-disk`) → **dashed caution chip** (`≠ .rfa disk`) so engineers never confuse a project-local edit with updating the firm library file.

### 3.2 Cut-Sheet PDF Provenance Architecture (Sidecar, Not Spec Pollution)

**Design rule:** `family.json` remains a pure, deterministic Revit build specification. Cut-sheet provenance lives in a **sibling sidecar artifact** (`<family-slug>.provenance.json`, stored in Host Work while editing and optionally exported beside `family.json` in the family folder):

```ts
export interface FamilyProvenanceSidecar {
  readonly schemaVersion: 1;
  readonly familyName: string;
  readonly sources: readonly {
    readonly sourceId: string; // e.g. "hcb-submittal-1.3"
    readonly fileName: string; // "HCB-Submittal.pdf"
    readonly llamaParseJobId: string; // "pjb-sm4jbe39xfbctnlhfyk87v9ahuxj"
    readonly pageCount: number;
    readonly pageRenderDir: string; // Host-served page-N.jpg directory
  }[];
  /** Per-table letter disambiguation table (prevents p.6 A=Depth vs p.7 A=Blower Clearance bugs). */
  readonly letterMaps: readonly {
    readonly sourceId: string;
    readonly page: number;
    readonly blockId: string; // LlamaParse block id (e.g. "p6-i2", "p7-i2")
    readonly tableTitle: string;
    readonly letters: Readonly<
      Record<
        string,
        {
          readonly semanticLabel: string;
          readonly targetParam?: string;
          readonly tableBbox: [number, number, number, number];
          readonly drawingBbox?: [number, number, number, number];
        }
      >
    >;
  }[];
  /** Parameter-level or (param, type)-level honesty ledger. */
  readonly entries: readonly {
    readonly paramName: string;
    readonly typeName?: string; // omitted = applies to all types
    readonly status: "cited" | "derived" | "estimated" | "ungrounded";
    readonly sourceId?: string;
    readonly page?: number;
    readonly blockId?: string;
    readonly letter?: string;
    readonly bbox?: [number, number, number, number];
    readonly derivation?: string; // e.g. "C - J - L (submittal prints bottom offset L)"
    readonly estimateBasis?: string; // e.g. "Scaled 0.33*B from undimensioned p.17"
    readonly authoredBy: "human" | "pea";
    readonly reviewedByHuman: boolean;
  }[];
}
```

Why this sidecar seam wins:

1. **Zero hash churn on `family.json`:** Adding a PDF highlight or reviewing a Pea citation never invalidates `FamilyModelBuild`'s plan hash.
2. **First-class Letter Collision Guard:** Because `letterMaps` is keyed by `(sourceId, page, blockId, letter)`, both the UI and Pea mechanically detect when the same letter (`A`, `B`, `C`, `D`) appears in multiple tables with conflicting meanings.
3. **Honest `ESTIMATED` propagation:** `family.reconcile.plan` can optionally stamp a short suffix (`[ESTIMATED: scaled from p.17]`) into Revit parameter tooltips from the sidecar so downstream Revit users see the honesty even inside Revit's native Properties palette.

---

## 4. Pea AX Workflows & Safety Boundaries

### 4.1 Autonomy vs. Human-Held Acts (ADR 0038 / ADR 0052)

- **Pea acts immediately (without asking):**
  - Parsing cut-sheet PDFs (`LlamaParse` → `letterMaps` + bboxes)
  - Running `family.inspect`, `families.census`, `family.reconcile.plan`, `families.migrate.plan`
  - Staging parameter values, formulas, connector wirings, and extraction proposals into shared **Host Work** (wearing `stagedBy: "pea"` green marks)
  - Building a fresh `.rfa` into a **new run folder** (`family.reconcile.apply(mode: "build")`) and running `family.verify` (`look` renders + `loadTest`) so the engineer gets visual & warning proof immediately
- **Held for the person (explicit confirm/Apply):**
  1. **Overwriting/discarding unsaved state** — overwriting an existing `.rfa` on disk (`S:\Standards\...`), overwriting a drifted cell (`modelDrift`), or applying a destructive reload into an active `.rvt` project.
  2. **Synchronizing / publishing** — synchronizing a workshared `.rvt` after a batch fleet migration or publishing a `.rfa` to the shared firm standards library.

### 4.2 Golden Pea AX Flow 1: "Turn this manufacturer PDF into a clean firm-standard family and show me the gut-check"

1. **Ingest & Map (`Host`):** Pea reads LlamaParse JSON + page images, builds `letterMaps` in `<slug>.provenance.json`, explicitly flagging any reused letters across pages (e.g., HCB `p.6 A–D` vs `p.7 A–D`).
2. **Draft Spec & Stage Work (`Host Work`):** Pea constructs/updates the `family.json` draft and stages all extracted values into `FamilyWorkDoc`. Every dimension gets an explicit status:
   - Tabulated dimension → `cited` (with exact `blockId` + `bbox` + `letter`)
   - Computed offset (e.g., `Supply Opening Top Offset = C - J - L`) → `derived`
   - Scaled from undimensioned drawing (e.g., `Drain Offset = 14.5in`, CAP `0.33·B`) → **`estimated`** (never disguised as cited!)
   - Missing order-specific data (e.g., HCB `MCA`/`MOCP`) → **`ungrounded`**
3. **Dry-Run Plan (`family.reconcile.plan`):** Pea validates schema, shared GUIDs, connector parameter bindings, and formula syntax across all types before touching Revit.
4. **Sandbox Build & Visual/Load Gut-Check (`family.reconcile.apply(mode: "build")` → `family.verify`):** Pea builds the `.rfa` into a run folder and runs `family.verify` across all key toggle states (`Mixing Box = Yes/No`, `OA Top = Yes/No`, `Discharge = 1..6`), capturing orthographic renders + `loadTest` warnings + dangling-connector checks.
5. **Human Audit & Save (`/family` Cut-Sheet Desk):** Pea opens/navigates the engineer to `/family?family=...&mode=audit` showing:
   - The **Pea Extraction Audit Queue** (5 pending items linked to PDF bboxes — click to verify in seconds)
   - The **Ungrounded / Estimated watchlist**
   - The **`family.verify` gut-check receipt** (e.g., flagging the 2 exposed OA connectors when `Mixing Box = No`)
   - One armed **`Save & Load into Project`** button held for the engineer.

### 4.3 Golden Pea AX Flow 2: "Migrate all 42 Mitsubishi heat pumps in this project to firm standards"

1. **Census (`families.census`):** Pea reads all loaded families in the active `.rvt`, identifies the 42 matching heat pump families, and highlights which ones already converged vs. have `project-override` disk drift.
2. **Dry-Run Batch Plan (`families.migrate.plan` with `HP.json`):** Pea plans all 42 families in one call, immediately surfacing exact refusals (e.g., `Mitsubishi_MUFZ-KJ` nested formula lock) and drift blocks before any family is mutated.
3. **Human Review & Execute (`/families`):** Engineer inspects the dry-run summary (`36 ready, 4 converged, 1 drift-blocked, 1 refused`), optionally re-plans the drifted family or clicks `Open in /family ↗` on the refused one, and presses **`Plan & Apply Batch`** (`families.migrate.apply`).
4. **Convergence Receipt:** Host records the `BatchConvergenceReceiptDto` (plan hashes, converged list, exact residue for refused families) in Work history so nothing fails silently.
