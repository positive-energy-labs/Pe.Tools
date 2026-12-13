# Schedules: proposed Revit and agent contract

Cleanroom proposal that goes with the four prototype variants in this folder. It is a design
proposal, not shipped behavior. Nothing here was run against Revit; every claim about Revit's own
behavior is marked as an assumption to prove on a live session.

The prototype's fixture model ([model.ts](./model.ts), [spec.ts](./spec.ts)) is a working sketch of
this contract. Where a name below matches a function there, the function shows the intended
behavior.

## The one idea

**The unit of a schedule edit is a write target, not a cell.**

A schedule cell is a view of one or more `(owner, parameter)` pairs:

- an instance parameter on one element: one target, one element changes
- a type parameter: one target (the type), every element of that type changes, including elements
  in other schedules or in none
- a grouped row: one target per element (or per type) in the row
- a Combined Parameters cell: several targets, one per part, each with its own owner

Everything a person or Pea needs to know before typing follows from the targets: how many elements
change (reach), whether the row disagrees with itself (`<varies>`), whether the value is editable,
whether somebody already staged it, and whether Revit moved since it was read. Two cells that show
the same type parameter are the same target, so they can never be staged to different values, and
a value staged once shows in every row it reaches.

Today's `schedule.cells.apply` asks the caller to carry the full reviewed binding per cell
(element id, parameter id, storage, read-only, hasValue, raw value). Under this proposal the read
hands out a target key and a freshness stamp, and the write takes those back. The binding stays
inside the library.

## Operations

Five ops replace the current three. Keys use the existing attribute vocabulary
(`OpSubject`, `OpTouches`, `OpCost`, `OpActor`).

| Key                | Subject  | Touches  | Cost     | Actor | Replaces                                         |
| ------------------ | -------- | -------- | -------- | ----- | ------------------------------------------------ |
| `schedule.read`    | View     | Metadata | Bounded  | Any   | cell reads inside `revit.detail.schedules`       |
| `schedule.write`   | Elements | Metadata | Mutation | Any   | `schedule.cells.apply`                           |
| `schedule.capture` | View     | Metadata | Bounded  | Any   | `schedule.capture` (kept, response grows)        |
| `schedule.plan`    | Document | Metadata | Bounded  | Any   | new: the dry run `schedule.apply` never had      |
| `schedule.apply`   | Document | Metadata | Mutation | Any   | `schedule.apply` (create-only becomes reconcile) |

`revit.catalog.schedules` stays as the cheap list (name, category, sheet, row count, itemized or
grouped). `revit.detail.schedules` should stop returning cell values; `schedule.read` is the one
path to them. That removes the second, weaker way to see a schedule's contents.

### `schedule.read`

One schedule, as targets. This is the op the grid and Pea both read.

```csharp
[Op("schedule.read", OpSubject.View, OpTouches.Metadata, Cost = OpCost.Bounded,
    Does = "Read one schedule as rows, columns and write targets: what each cell shows, which "
         + "parameters on which elements or types it would write, and how many elements that reaches.")]
public sealed record ScheduleReadRequest(
    ViewRef Schedule,
    RowWindow? Rows = null,          // null = all; large schedules page by row
    bool ExpandGroups = false,       // true adds the member elements under each grouped row
    bool IncludeHidden = true);      // hidden fields still carry data people need (Count, parts)

public sealed record ScheduleReadResponse(
    ScheduleFacts Schedule,          // name, category, sheets it is placed on, itemized or grouped
    IReadOnlyList<ScheduleColumn> Columns,
    IReadOnlyList<ScheduleRow> Rows,
    IReadOnlyDictionary<string, WriteTarget> Targets,   // keyed by TargetKey, shared across cells
    string ReadStamp);               // opaque; a later write names the stamp it reviewed

public sealed record ScheduleColumn(
    string Key, string Header, string? HeaderGroup, bool Hidden,
    ColumnHome Home,                 // Instance | Type | Combined | Calculated | Count | Absent
    string? ParameterId, StorageKind Storage, string? Unit,
    IReadOnlyList<CombinedPart>? Parts);   // prefix, separator, suffix and parameter per part

public sealed record ScheduleRow(
    string RowId,                    // stable across reads: element id, or the group's sort key
    int ElementCount,
    IReadOnlyList<ElementRef>? Members,    // only with ExpandGroups
    IReadOnlyList<ScheduleCell> Cells);

public sealed record ScheduleCell(
    string Text,                     // exactly what Revit prints, including "<varies>"
    IReadOnlyList<string> TargetKeys,      // one, many (grouped), or one per part (combined)
    bool Varies,
    IReadOnlyList<ValueCount>? Spread,     // "8 x 150, 4 x 200" when Varies
    CellLock? Lock);                 // why a cell cannot be written, in one sentence

public sealed record WriteTarget(
    string Key,                      // "type:<typeId>:<paramId>" or "el:<elementId>:<paramId>"
    TargetOwner Owner,               // Element | Type
    ElementRef OwnerRef, string OwnerLabel,
    string ParameterId, string ParameterName,
    StorageKind Storage, string? Unit,
    string? RawValue, string DisplayValue, bool HasValue,
    int Reach,                       // elements this write changes, anywhere in the model
    IReadOnlyList<ReachGroup> ReachBySchedule,   // "Fan Schedule: 4, Range Hood Fan Schedule: 2, unscheduled: 0"
    string ValueStamp);              // freshness of this one value
```

Notes on the shape:

- `Targets` is a dictionary beside the rows, not nested in cells, because a type target is shared
  by many cells. This is what lets a client show "writes 6 elements: this row and 5 more, 2 outside
  this schedule" without a second call.
- `Lock` covers read-only parameters, calculated fields, Count, parameters missing from the
  element, and elements owned by another user in a workshared model.
- `Spread` is capped (top values plus a remainder count) so a grouped row of 400 terminals stays
  bounded.
- **Assumption to prove:** that Revit's schedule API lets us map every body cell back to its
  element set reliably. The repo already has a cell-binding proof test
  (`dotnet/Pe.Revit.Tests/Proofs/Schedules/ScheduleCellBindingProofTests.cs`); this proposal leans
  on that and needs the grouped-row and Combined Parameters cases proven the same way.

### `schedule.write`

Writes targets, not cells. One Revit transaction.

```csharp
[Op("schedule.write", OpSubject.Elements, OpTouches.Metadata, Cost = OpCost.Mutation,
    Does = "Write reviewed values to schedule write targets in one transaction. Each target names "
         + "the value stamp it was reviewed against; a target Revit has since changed is refused "
         + "alone and the rest still write.")]
public sealed record ScheduleWriteRequest(
    IReadOnlyList<TargetWrite> Writes,
    WritePolicy OnRefusal = WritePolicy.WriteTheRest);   // or AllOrNothing

public sealed record TargetWrite(
    string TargetKey, string Value,          // display text or raw; the library parses with units
    string ReviewedStamp,                    // WriteTarget.ValueStamp from the read
    int ReviewedReach);                      // refuses if the type gained or lost elements since

public sealed record ScheduleWriteResponse(
    IReadOnlyList<TargetResult> Results,     // same order as the request
    int ElementsChanged, string? UndoName);

public sealed record TargetResult(
    string TargetKey, TargetOutcome Outcome, // Written | Unchanged | Refused
    WriteRefusal? Refusal, WriteTarget Now); // the fresh target either way
```

Refusals, each with a plain sentence and the current value so the client can show the drift:

| Code           | Meaning                                                            |
| -------------- | ------------------------------------------------------------------ |
| `Moved`        | Revit's value differs from the reviewed stamp                      |
| `ReachChanged` | the type now reaches a different number of elements than reviewed  |
| `NotANumber`   | the text does not parse for this storage and unit                  |
| `ReadOnly`     | the parameter is read-only or driven by a formula                  |
| `Missing`      | the element, type or parameter no longer exists                    |
| `Borrowed`     | another user owns the element in a workshared model                |
| `Conflict`     | the same target appears twice in the request with different values |

`ReviewedReach` is new and deliberate. The most expensive schedule mistake is a type edit that
reaches more than the person thought. If somebody placed three more of that fan type between the
read and the write, the write should stop and say so.

### `schedule.capture`

Kept, with two additions to the response:

- `Folds`: for each run of captured fields that exactly equals a library fragment, the fragment's
  path. The client offers "these 7 columns are your Header fragment" instead of 7 loose fields.
  Matching is exact on parameter, header, hidden flag and order. The library is passed in the
  request (`FragmentLibrary`), so the op stays stateless and never reads the pod folder itself.
- `Unportable`: fields that will not survive on another project (project parameters with no shared
  GUID, calculated fields whose formula names a missing parameter), each with a reason.

It still never captures cell values.

### `schedule.plan` and `schedule.apply`

Today `schedule.apply` only creates. A firm with standards needs to bring an existing schedule back
in line, and needs to see the change before it happens.

```csharp
[Op("schedule.plan", OpSubject.Document, OpTouches.Metadata, Cost = OpCost.Bounded,
    Does = "Compare resolved schedule specs with the open project and say, per spec, whether "
         + "applying would create, update or leave the schedule alone, and what would be skipped.")]
public sealed record SchedulePlanRequest(IReadOnlyList<ResolvedSpec> Specs);

public sealed record SchedulePlan(
    string SpecPath, PlanVerb Verb,          // Create | Update | Match | Invalid
    ViewRef? Existing,
    IReadOnlyList<PlanStep> Steps,           // add field, drop field, reorder, retitle, hide, regroup, refilter
    IReadOnlyList<SkippedField> Skipped,     // parameter not in this project, with the nearest name
    string PlanStamp);

[Op("schedule.apply", OpSubject.Document, OpTouches.Metadata, Cost = OpCost.Mutation,
    Does = "Apply planned schedule specs: create missing schedules and reconcile existing ones. "
         + "One transaction per spec; a spec whose plan no longer matches the project is refused.")]
public sealed record ScheduleApplyRequest(
    IReadOnlyList<PlannedSpec> Specs,        // ResolvedSpec + the PlanStamp that was reviewed
    MissingParameterPolicy Missing = MissingParameterPolicy.SkipField);  // or RefuseSpec
```

- **`$include` is resolved before Revit sees it.** The request carries `ResolvedSpec` (fields
  already flattened, each tagged with the fragment it came from). Composition is a Host concern,
  so the Revit side has one spec shape and the fragment origin still comes back in plans and
  receipts.
- **Update never deletes a schedule and never touches cell values.** It changes the definition
  only. Dropping a field removes the column, not the parameter data.
- Receipts stay per member, as today, and gain the plan steps actually performed.
- **Assumption to prove:** that reordering and re-heading fields on a placed schedule keeps its
  sheet placement and column widths. If not, `Update` needs a "widths will reset" warning step.

## What Host owns and what it only reads

| Concern                                                        | Owner                                   |
| -------------------------------------------------------------- | --------------------------------------- |
| Staged values, who staged them (person or Pea), review state   | Host Work (one persisted event model)   |
| PDF evidence: file, page, box, printed text, parser confidence | Host Work, attached to the staged value |
| Undo of staging                                                | Host Work                               |
| Spec files, fragments, batches, `$include` resolution          | Host (pod folder), stateless to Revit   |
| Cell contents, targets, reach, locks, freshness stamps         | Revit, via `schedule.read`              |
| Refusing a stale or unsafe write                               | Revit, via `schedule.write`             |

Host Work events (names illustrative):

```ts
type ScheduleWorkEvent =
  | {
      kind: "staged";
      target: TargetKey;
      value: string;
      by: "human" | "pea";
      reviewedStamp: string;
      source?: { doc: string; page: number; box: Box; printed: string; confidence: number };
    }
  | { kind: "accepted"; targets: TargetKey[] } // a person accepts Pea's reading
  | { kind: "unstaged"; targets: TargetKey[] }
  | { kind: "reread"; target: TargetKey; now: WriteTarget } // take Revit's value, drop the stage
  | { kind: "written"; results: TargetResult[] };
```

Rules the prototype already follows:

- A Pea reading is staged **open**. It shows in the grid in Pea's color but a commit skips it until
  a person accepts it. This keeps "Pea acts without asking" true for staging while a misread
  number (the fixture has MCA 33.2 read from a printed 38.2 at confidence 0.61) cannot reach Revit
  unreviewed.
- Drift is derived, never stored: a staged value whose `reviewedStamp` no longer matches the
  latest read is drift. There is no second writable copy of Revit's value.
- A commit sends accepted human and accepted Pea stages together, gets per-target results, keeps
  refused ones staged with Revit's current value beside them, and clears the rest.

Neither of the two held acts (synchronize, discard state) is involved. Schedule writes are ordinary
undoable Revit transactions.

## How Pea works with this

**Fill a schedule from a submittal PDF**

1. `revit.catalog.schedules` to find the schedule; `schedule.read` once.
2. Parse the PDF table (Host-side, no Revit). Match rows to schedule rows by model or tag.
3. Stage one event per target, with the box and printed text. For type parameters Pea stages the
   type target once, not once per row, because the read told it they are the same target.
4. Tell the person what it staged, what it could not match, and which readings are low confidence.
   Pea does not call `schedule.write` for its own unreviewed readings.

**Answer "what happens if I change this?"** One `schedule.read`, then read `Reach` and
`ReachBySchedule` off the target. No script needed.

**Bring a project to firm standard**

1. Resolve the batch (Host), `schedule.plan` for all members.
2. Report: 7 to create, 1 to update (with its steps), 19 match, 1 skips a field because the
   parameter is not in this project.
3. `schedule.apply` on request, or directly when asked to "apply the standards".

**Adopt a schedule somebody built by hand** `schedule.capture` with the fragment library, show the
folds, save the spec.

AX points that matter here:

- One read, one write, one plan, one apply. No "reviewed binding" payload for the agent to
  assemble, which is where today's `schedule.cells.apply` is hardest to use correctly.
- Every refusal is a sentence plus the current value, so Pea can recover without a second read.
- Keys are stable strings Pea can quote back to the person ("type SQ-100 exhaust, MOCP").

## Delete, merge, keep

| Existing                                    | Verdict                                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `schedule.cells.apply`                      | **Delete.** Replaced by `schedule.write`. No shim; the caller-supplied binding goes away. |
| `schedule.apply` (create-only)              | **Replace in place** with plan-then-reconcile. Same key, new request.                     |
| `schedule.capture`                          | **Keep**, add `Folds` and `Unportable`.                                                   |
| cell values in `revit.detail.schedules`     | **Delete.** Detail keeps definition facts; values come only from `schedule.read`.         |
| `revit.catalog.schedules`                   | **Keep** as the cheap list; add sheet placement and itemized-or-grouped if absent.        |
| `Internal = true` on the schedule mutations | **Drop.** With target keys and stamps these are safe public contracts for Pea and pods.   |

## Gaps found in shared UI while building

Not part of the Revit contract, but the prototypes had to work around them:

1. **`@pe/ui/grid` does not expose its selected range.** Fill-down (Ctrl+D) in the prototype reads
   selected cells from the DOM. A real implementation needs the range on a callback or a ref.
2. **`@pe/ui/grid` always takes focus when it lands on a cell.** The Review ledger wants the sheet
   to scroll to a change while the reviewer's focus stays in the inbox. The prototype takes focus
   back after the fact.
3. **`@pe/ui/list` group heads past the first drift when the list scrolls** (observed in headless
   Chromium with two-line rows): the head is sticky inside a block positioned with a transform.
   The prototype turns the stickiness off in its own CSS.
4. **The app frame mounts a route that is not in the route manifest twice** (once visible in Pea's
   dock, once inert). The prototype draws only the reachable copy and takes the window below the
   shell line as its stage. A real Schedules route registers in the manifest and this goes away.
5. **Ctrl+K belongs to the shell.** The prototype's "go to schedule" uses Ctrl+G.

## Open questions for the owner

1. **Reach guard strictness.** Should a type write refuse when reach changed at all, or only when
   it grew? Recommendation: refuse on any change; the sentence tells the person what happened.
2. **Missing parameters on apply.** Skip the field and say so (prototype default), or offer to add
   the shared parameter to the project as part of the plan? Recommendation: skip in round one, add
   later as an explicit plan step.
3. **Pea writing its own high-confidence readings.** The proposal holds every Pea reading for a
   person. A threshold ("write at 0.95 and above") is possible, but a misread number is silent
   damage on a construction document. Recommendation: no threshold until there is real accuracy
   data.
