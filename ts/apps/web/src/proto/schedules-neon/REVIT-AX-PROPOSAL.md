# Schedules — Cleanroom Revit / Host / Pea AX Contract Proposal

**Scope:** Cleanroom backend, Host Work, and Agent Experience (AX) design backing the 4 interactive `/proto-schedules-neon` variants (`A` Timetable Workbench, `B` Zero-Chrome Sheet, `C` Dual-Plane Companion, `D` Atlas & Pipeline).  
**Posture:** Greenfield, no compatibility shims. Libraries (`Pe.Revit.Schedules`) own Revit/domain semantics and stay **Design Automation (DA)–safe** (pure `Document` extensions, no `UIApplication`). `Pe.App` is a thin bridge adapter. `@pe/host-core` owns portable `$include` resolution, schema validation, Work state, and PDF provenance storage.

---

## 1. Core Architectural Shifts

1. **Cells carry binding & cardinality semantics, never bare strings.**  
   A schedule cell is not a spreadsheet string—it is a projection of a Revit parameter binding (`Instance`, `Type`, `Combined`, `Calculated`, `System`) over `1..N` elements. Every sheet read returns compact binding metadata so the grid, the blast-radius reviewer, and Pea all know _before_ editing whether a write mutates 1 instance, 3 rows of a Type, 18 grouped `<varies>` elements, or 2 hidden constituent parameters.
2. **Type-keyed Work staging (single canonical state, ADR 0071).**  
   When a human or Pea edits a Type parameter on `EF-1`, Host Work stages the edit at `type:<typeUniqueId>/<parameterKey>` rather than `row:EF-1/...`. The UI projects that single Work entry onto every sibling row (`EF-1`, `EF-2`, `EF-3`) and onto cross-schedule ripple views automatically—making conflicting edits to the same Type unrepresentable.
3. **Host resolves `$include` fragments; Revit receives canonical resolved specs.**  
   Today's legacy `$include` paths (`@local/CmdScheduleManager/...`) couple Revit add-in code to local disk layout. In the clean architecture, `@pe/host-core` resolves portable `$include` fragments (`@firm/...`, `@project/...`), validates against the C#-generated JSON Schema, and sends a pure, self-contained `ScheduleSpecDto` over the bridge. Revit stays filesystem-free and DA-safe.
4. **Idempotent `schedule.spec.reconcile` replaces create-only `schedule.apply`.**  
   Specs should diff, preflight missing project/shared parameters, create missing schedules, and reconcile drifted schedules _in-place_ (preserving existing `ScheduleSheetInstance` viewports on sheets!).

---

## 2. Proposed C# `[Op]` & DTO Surface

All operations target an explicit session/document (`DocumentTarget`, no silent default session).

| Op Key                    | Kind      | Subject                    | Touches                        | Cost                    | DA-Safe           | Purpose                                                                                                                                          |
| ------------------------- | --------- | -------------------------- | ------------------------------ | ----------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schedule.roster.read`    | Read      | `Document`                 | None                           | Low (`~40ms`)           | Yes               | Project-wide schedule index, sheet placements, row counts, spec fingerprints, and cross-schedule parameter usage map                             |
| `schedule.sheet.read`     | Read      | `ViewSchedule`             | None                           | Medium (`~80ms`)        | Yes               | Binding-rich 2D matrix (columns, header bands, hidden formatting cols, rows, `<varies>` ranges, combined constituents, `basisDigest`)            |
| `schedule.spec.capture`   | Read      | `ViewSchedule`             | None                           | Low (`~30ms`)           | Yes               | Captures schedule structure (never cell values) as canonical `ScheduleSpecDto` for versioning or `$include` extraction                           |
| `schedule.spec.reconcile` | Write     | `Document`                 | `ViewSchedule` (create/modify) | Medium (`~150ms/sched`) | Yes               | Preflight (`mode: "plan"`) or apply (`mode: "apply"`) one spec or a batch manifest (`batch-all-mech.json`) with structured per-schedule receipts |
| `schedule.cells.commit`   | Write     | `ViewSchedule`             | Model elements & Types         | Medium (`~120ms`)       | Yes               | Transactional write of staged cells with per-cell drift checks, Type blast-radius verification, Combined decomposition, and `<varies>` guards    |
| `schedule.view.locate`    | UI Action | `ViewSchedule` / `Element` | Active UI selection            | Instant                 | No (Desktop only) | Opens schedule view or selects / section-boxes backing model elements (`N4` take-me-there)                                                       |

### 2.1 `schedule.roster.read`

Powers instant `<1s` jump across 30+ schedules (Variants A/B/C) and the Project Schedule Atlas + Cross-Schedule Ripple Strip (Variant D) in one lightweight read.

```csharp
[Op("schedule.roster.read", Kind = OpKind.Read, Cost = OpCost.Low, DaSafe = true)]
public sealed record ScheduleRosterReadRequest(
    bool IncludeInternalKeySchedules = false,
    bool IncludeParameterUsageIndex = true
);

public sealed record ScheduleRosterReadResponse(
    string DocumentFingerprint,
    IReadOnlyList<ScheduleRosterEntryDto> Schedules,
    // Maps ParameterKey -> list of ScheduleUniqueIds displaying that parameter (powers Cross-Schedule Ripple)
    IReadOnlyDictionary<string, IReadOnlyList<string>> ParameterToSchedules
);

public sealed record ScheduleRosterEntryDto(
    string ScheduleUniqueId,
    string Name,
    string CategoryName,
    string Discipline,
    string? ViewTemplateName,
    bool IsItemized,
    int RowCount,
    int ElementCount,
    int VisibleColumnCount,
    int HiddenColumnCount,
    IReadOnlyList<SheetPlacementDto> PlacedOnSheets,
    string StructureDigest // SHA-256 of canonical ScheduleSpecDto for instant spec-drift detection
);

public sealed record SheetPlacementDto(string SheetNumber, string SheetName, string SheetUniqueId);
```

### 2.2 `schedule.sheet.read`

Compact, strongly-typed matrix read designed for both `@pe/ui/grid` and Pea. Avoids shipping raw ElementIds as display labels (follows `I1`: human Subject names + stable `UniqueId`s only in machine slots).

```csharp
[Op("schedule.sheet.read", Kind = OpKind.Read, Cost = OpCost.Medium, DaSafe = true)]
public sealed record ScheduleSheetReadRequest(
    string ScheduleUniqueId,
    bool IncludeHiddenColumns = true,
    int VariesSampleLimit = 12 // Bounded preview of individual instances inside <varies> cells
);

public sealed record ScheduleSheetReadResponse(
    string ScheduleUniqueId,
    string Name,
    string CategoryName,
    bool IsItemized,
    string BasisDigest, // Observation fence for drift detection
    int CategoryElementTotal, // Powers Variant D's Filter Funnel ("12 of 42 Mechanical Equipment")
    IReadOnlyList<ScheduleColumnDto> Columns,
    IReadOnlyList<ScheduleRowDto> Rows
);

public enum ParameterBindingKind { Instance, Type, Combined, Calculated, System }

public sealed record ScheduleColumnDto(
    string Key,
    string ParameterKey,        // Stable BuiltInParameter name or Shared Parameter GUID
    string ParameterName,
    string Header,
    string? HeaderGroup,
    double WidthFeet,
    bool IsHidden,
    ParameterBindingKind Binding,
    string? ReadOnlyReason,     // e.g. "Formula: 0.72 * OpenLength * OpenWidth / 144"
    string? UnitTypeId,         // ForgeTypeId / display unit token
    string? DisplayUnitSymbol,  // "CFM", "in. wg", "\""
    string ValueKind,           // "text" | "number" | "integer" | "yesno" | "enum"
    IReadOnlyList<CombinedConstituentDto>? CombinedParts
);

public sealed record CombinedConstituentDto(
    string ParameterKey,
    string ParameterName,
    string Separator,
    string? DisplayUnitSymbol,
    string? HiddenCompanionColumnKey
);

public sealed record ScheduleRowDto(
    string RowKey,              // Stable: element UniqueId (itemized) or deterministic group key (non-itemized)
    string SubjectLabel,        // Human-readable Tag / Mark (never bare ElementId)
    string TypeUniqueId,
    string TypeName,
    string FamilyName,
    int ElementCount,           // 1 when itemized, N when grouped
    IReadOnlyList<string> ElementUniqueIds,
    IReadOnlyDictionary<string, ScheduleCellDto> Cells
);

public sealed record ScheduleCellDto(
    string DisplayValue,        // Revit-formatted string (or "<varies>")
    string? RawValue,           // Canonical invariant string/number for math & drift compare
    bool IsVaries,
    VariesSummaryDto? Varies,
    IReadOnlyDictionary<string, string>? ConstituentRawValues // Populated for Binding == Combined
);

public sealed record VariesSummaryDto(
    int InstanceCount,
    string? MinDisplay,
    string? MaxDisplay,
    IReadOnlyList<VariesMemberDto> Sample // Bounded by VariesSampleLimit
);

public sealed record VariesMemberDto(
    string ElementUniqueId,
    string SubjectLabel,
    string LevelName,
    string? RoomName,
    string DisplayValue
);
```

### 2.3 `schedule.cells.commit` (Plan + Apply)

Replaces blind string cell writes with a binding-aware, drift-checked transactional commit.

```csharp
[Op("schedule.cells.commit", Kind = OpKind.Write, Cost = OpCost.Medium, DaSafe = true)]
public sealed record ScheduleCellsCommitRequest(
    string ScheduleUniqueId,
    CommitMode Mode, // Plan | Apply
    IReadOnlyList<ScheduleCellWriteDto> Writes
);

public sealed record ScheduleCellWriteDto(
    string TargetKind,          // "instance" | "type" | "group"
    string TargetKey,           // ElementUniqueId, TypeUniqueId, or RowKey
    string ParameterKey,        // Underlying parameter (for Combined, caller sends constituent keys!)
    string NewValue,            // Raw or display-parsed value
    string? ExpectedBasisValue, // Optional optimistic-concurrency guard; mismatch -> CellDrift refusal
    int? ExpectedCardinality,   // Guard for Type / Group writes; mismatch -> BlastRadiusChanged refusal
    string Actor                // "human" | "pea" (recorded in Revit transaction name & Host History)
);

public sealed record ScheduleCellsCommitResponse(
    CommitMode Mode,
    string? TransactionId,
    int ElementsTouched,
    IReadOnlyList<ScheduleCellWriteResultDto> Results
);

public sealed record ScheduleCellWriteResultDto(
    string TargetKey,
    string ParameterKey,
    string Status,              // "ok" | "planned" | "refused-drift" | "refused-readonly" | "refused-range" | "refused-cardinality"
    string? PriorValue,
    string? ActualModelValue,   // Returned on refused-drift so UI renders honest "Revit: 1450" immediately
    int AffectedElementCount,
    IReadOnlyList<string> AffectedSubjectLabels,
    string? RefusalReason
);
```

**Refusal Guarantees:**

- **No silent overwrites:** If `ExpectedBasisValue` disagrees with Revit's live parameter value at commit time, Revit returns `refused-drift` with `ActualModelValue` and rolls back (or skips per atomic policy), allowing the UI to paint `data-damage="drift"` and offer `Adopt Revit` vs `Keep staged`.
- **No accidental Type blasts:** If a Type gained/lost instances since the sheet read (`ExpectedCardinality != actual`), `refused-cardinality` surfaces the updated affected tags before mutating.
- **Combined parameters decompose cleanly:** Editing `Opening` (`22" x 22"` → `16" x 12"`) sends two `ScheduleCellWriteDto` items (`PE_M_Grd_OpenLength = 16`, `PE_M_Grd_OpenWidth = 12`) in one atomic Revit transaction so the visible combined column, hidden formatting columns, and dependent formula columns (`Min. Free Area`) all regenerate in lockstep.

### 2.4 `schedule.spec.capture` & `schedule.spec.reconcile`

```csharp
[Op("schedule.spec.capture", Kind = OpKind.Read, Cost = OpCost.Low, DaSafe = true)]
public sealed record ScheduleSpecCaptureRequest(string ScheduleUniqueId);

[Op("schedule.spec.reconcile", Kind = OpKind.Write, Cost = OpCost.Medium, DaSafe = true)]
public sealed record ScheduleSpecReconcileRequest(
    CommitMode Mode, // Plan | Apply
    bool CreateMissing,
    bool UpdateExisting,
    IReadOnlyList<ResolvedScheduleSpecDto> Specs // Host resolves $include fragments before calling Revit
);

public sealed record ScheduleSpecReconcileResponse(
    CommitMode Mode,
    IReadOnlyList<ScheduleReconcileReceiptDto> Receipts
);

public sealed record ScheduleReconcileReceiptDto(
    string ScheduleName,
    string Action, // "created" | "reconciled" | "unchanged" | "blocked-missing-params"
    string? ScheduleUniqueId,
    int FieldsApplied,
    IReadOnlyList<string> MissingProjectParameters,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<ScheduleSpecDiffEntryDto> Diffs,
    long DurationMs
);
```

**Why Host owns `$include` resolution:**  
A portable firm spec (`Fan.json`) uses composable fragments (`@firm/schedules/_fields/Header`, `Fan-Performance`, `Electrical`, `Physical Characteristics`) and batch manifests (`batch-all-mech.json`). Keeping `$include` expansion, schema validation (Ajv), and reverse-matching (matching a captured schedule's fields back to firm fragments) inside `@pe/host-core` means:

- Specs work identically on Linux CI, Desktop Revit, and Autodesk Design Automation.
- The Web UI (`@pe/ui/editor` `JsonEditor`) validates against the exact same C#-generated JSON Schema with live `x-options` completion backed by `schedule.roster.read` / project parameter reads.
- `schedule.spec.reconcile(mode: "plan")` gives an exact preflight receipt (e.g., `HU.json blocked: missing PE_M_Hum_LbPerHr`) _before_ touching the Revit model.

---

## 3. Host Work, 7-Axis `StateCell` & PDF Provenance (ADR 0071)

Schedules use one canonical Host Work document per open Revit project (`bindProject(docKey, "schedules")`):

```ts
interface SchedulesWorkDoc {
  /** Keyed by `${targetKind}:${targetKey}/${parameterKey}` so Type edits exist once! */
  cells: Record<
    string,
    StateCell<string> & {
      provenance?: {
        kind: "pdf-bbox";
        pdfId: string;
        filename: string;
        page: number;
        bbox: [number, number, number, number];
        excerpt: string;
        confidence: "high" | "check";
      };
    }
  >;
  /** Unsaved portable spec drafts keyed by spec file path or scheduleUniqueId */
  specDrafts: Record<string, { text: string; baseDigest: string }>;
}
```

### Mapping the 7-Axis `StateCell`

- `binding`: `{ kind: "instance" | "type" | "group", targetKey, parameterKey, scheduleId }`
- `value`: currently staged value (rendered bold if `source === "human"`, pea-folded if `source === "pea"`)
- `model`: last observed Revit value from `schedule.sheet.read` (at `BasisDigest`)
- `pending`: in-flight commit flag (owned by `@pe/ui/write` registry, never local component state)
- `drift`: populated when a fresh `schedule.sheet.read` returns `model !== stagedBase` — rendered with ground's static `data-damage` + `Revit: <val>` badge, never silently overwritten
- `freshness`: `"live" | "stale" | "unknown"`
- `source`: `"human" | "pea"` — drives distinct UI rendering and shared Timeline history (`?at=`)

### Safety & Held-Act Boundaries (ADR 0038 / ADR 0052)

- **Pea acts without asking:** reading schedules, parsing submittals, staging cell proposals into shared Work (with PDF bbox citations), capturing specs, running `schedule.spec.reconcile(mode: "plan")`.
- **Preview-to-Do (armed button):** committing staged cells (`schedule.cells.commit`) and reconciling specs (`schedule.spec.reconcile`) always present a structured plan showing `ValueDiff`, Type blast-radius row list, grouped element count, and missing-parameter warnings before apply.
- **Human-held acts:** Synchronizing to Central and discarding/overwriting unsaved human staged edits remain strictly held for the person.

---

## 4. High-Leverage Pea AX Workflows

1. **Submittal PDF → Schedule Fill with BBox Verification**
   - User drops `Greenheck-Submittal-2026-Rev2.pdf` into chat or Pea dock.
   - Pea parses tables via LlamaParse (preserving normalized page bounding boxes) and calls `schedule.sheet.read("Fan Schedule")`.
   - Pea stages proposals into shared Work (`source: "pea"`, attaching `provenance.pdfBbox` and flagging uncertain items like curb-adapter weight as `confidence: "check"`).
   - User opens `/schedules` (e.g., Dual-Plane Companion or Cell Ledger PDF Peek), inspects the highlighted PDF bbox alongside the live grid cell, accepts with one click (or edits), and commits in one Revit transaction.
2. **Firm Standard Rollout (`batch-all-mech.json`)**
   - Engineer asks Pea: _"Bring this project's mechanical schedules up to PE standards."_
   - Pea calls `schedule.roster.read` + `schedule.spec.reconcile(mode: "plan")` across the 27-schedule manifest.
   - Pea reports in one concise table: `14 aligned`, `2 drifted (Fan, Pumps)`, `9 ready to create`, `2 blocked by missing shared params (HU, WS)`.
   - Pea creates/reconciles the clean schedules and optionally launches Family Foundry / shared-parameter binding for the 2 missing parameters.
3. **Cross-Schedule Consistency & `<varies>` Audit**
   - Because `schedule.roster.read` exposes `ParameterToSchedules`, Pea can audit inconsistencies across `Fan Schedule`, `Electrical Motor Schedule`, and `Duct Loss` calculations, flagging grouped `<varies>` cells where an instance outlier breaks design criteria, and staging clean diffs into shared Work.

---

## 5. What to Delete or Merge (No Shims)

| Existing / Legacy Seam                      | Action      | Replacement                                                                                                             |
| ------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| Create-only `schedule.apply`                | **Delete**  | `schedule.spec.reconcile` (`plan` + `apply`, create + update in-place + batch manifest)                                 |
| Bare string `schedule.cells.apply`          | **Replace** | `schedule.cells.commit` (binding-aware Type/Instance/Combined/Group writes + per-cell drift checks)                     |
| Revit-side `$include` file path resolution  | **Delete**  | `@pe/host-core` portable `$include` resolver + Ajv schema validation before bridge call                                 |
| Flat string-only schedule table read        | **Delete**  | `schedule.roster.read` + `schedule.sheet.read` (binding, cardinality, combined parts, `<varies>` sample, `BasisDigest`) |
| Separate UI-only undo stack for table edits | **Forbid**  | Single shared Host Work Timeline (`?at=`) owning both human and Pea edits                                               |
