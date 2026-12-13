# Family & Families: Revit and Pea contract proposal

Companion to the `/proto-family-fable` round. A proposal, not a decision: nothing here is
implemented, and the op keys, DTO names and refusal codes below are new unless marked "today".
It was written from the four prototypes and the real sample data, not from the history of the
current ops.

## 1. What the prototypes needed that today's ops cannot answer

Each row is something a variant draws from fixture data because no current op returns it.

| The surface shows                                                           | Variant | What is missing today                                                                        |
| --------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| "This cell came from p.6, column A, row HCB30/HCB40"                        | all     | Nowhere to store a value's source. `family.json` has no place for it and should not get one. |
| "Letter J means height on p.6 and top offset on p.5"                        | C       | A letter is not a stored thing. The reading of a table lives in someone's head.              |
| "Power connector: Apparent Power is 0 on 8 of 8 types"                      | A, B    | Validation that evaluates formulas per type before Revit is touched.                         |
| "Outside-air connector stays when Mixing Box is off"                        | B       | A statement of what each toggle shows, hides and leaves dangling.                            |
| "This parameter sizes a connector / labels a dimension / feeds a formula"   | A, B    | A usage index. Today the caller re-derives it by walking the spec.                           |
| One cell changed, write it now                                              | A       | The only write path is the full spec reconcile.                                              |
| "Loaded copy differs from the file on disk"                                 | A, D    | No comparison of a loaded family to its `.rfa`.                                              |
| Per family, per step: +33 shared, 7 mapped, formulas refused, connector new | D       | The plan is one blob per family. Steps, refusals and held families are not separable.        |
| "17 families will keep refused steps as residue"                            | D       | Refusal is all-or-nothing per family.                                                        |

## 2. Shape of the redesign

Three nouns, one loop, one ledger of sources.

- **Family** is one family, wherever it lives: an open `.rfa` document, a file on disk, or a
  family loaded in a project. One address type (`FamilyRef`) covers all three, so every family op
  works on all three and the `family.*` / `families.*` split disappears.
- **Patch** is `{ select, patch, run }` applied to a set of families. A spec is a patch whose
  selection is one family and whose patch is the whole model. Same engine, same plan, same receipt.
- **Sources** is a sidecar that says where each value came from. It is never build input.

```csharp
// One address for a family. Exactly one arm is set; the decoder refuses two.
public sealed record FamilyRef {
    public string? OpenDocument { get; init; }   // title of an open family document
    public string? File { get; init; }           // .rfa path; Revit opens and closes it
    public LoadedFamily? Loaded { get; init; }   // { Project, FamilyName }; edited in place, reloaded
}

// Every read returns it, every write demands it back. Stale basis is a refusal, never a merge.
public sealed record FamilyBasis(string Ref, string ContentHash, DateTimeOffset ReadAt);
```

## 3. Proposed ops

Attribute style follows `Op.cs` (key, subject, touches, cost). Effect is the handler's scope type.

### 3.1 Read one family

```csharp
[Op("family.read", OpSubject.FamilyDocument, OpTouches.Geometry, Cost = OpCost.Bounded,
    Does = "Read one family as a portable spec plus the anatomy a person needs to trust it.")]
FamilyReadData Read(FamilyReadRequest request, TransactRead scope);

public sealed record FamilyReadRequest(FamilyRef Family, FamilyReadParts Parts = FamilyReadParts.All);
[Flags] public enum FamilyReadParts { Spec = 1, Uses = 2, Toggles = 4, Residue = 8, All = 15 }

public sealed record FamilyReadData {
    public required FamilyBasis Basis { get; init; }
    public required JsonElement Spec { get; init; }            // the portable family.json
    public required IReadOnlyList<ParameterUse> Uses { get; init; }
    public required IReadOnlyList<ToggleEffect> Toggles { get; init; }
    public required IReadOnlyList<Residue> Residue { get; init; }  // what the spec cannot hold
}

// "PE_G_Dim_Length1 sizes clearance-bottom.Length and labels unit-length."
public sealed record ParameterUse(string Parameter, UseKind Kind, string Part, string? Property);
public enum UseKind { ConnectorProperty, Dimension, FormVisibility, NestedFamily, Formula }

// "Mixing Box = No hides mixing-box, and leaves duct-outsideair-top with nothing to sit on."
public sealed record ToggleEffect(string Toggle, IReadOnlyList<string> Shows,
    IReadOnlyList<string> Hides, IReadOnlyList<string> Dangles);
```

Replaces `family.capture` and `families.capture` (today). `Uses` and `Toggles` are computed in the
library from the same graph the build walks, so the web and Pea stop re-deriving them. The
prototype derives both in `model.ts`; that code is the reference for what to return, not a keeper.

### 3.2 Check without Revit

```csharp
[Op("family.check", OpSubject.None, OpTouches.Metadata, Cost = OpCost.Cheap,
    Does = "Validate a family spec and evaluate every formula for every type, without Revit.")]
FamilyCheckData Check(FamilyCheckRequest request);

public sealed record FamilyCheckRequest(JsonElement Spec);
public sealed record FamilyCheckData(IReadOnlyList<Finding> Findings, IReadOnlyList<TypeValues> Evaluated);

public sealed record Finding {
    public required string Code { get; init; }        // closed set, see 3.7
    public required FindingWeight Weight { get; init; }  // Blocking | Note
    public required string Part { get; init; }        // "connectors/electrical-powerbalanced"
    public required string JsonPointer { get; init; } // where to put the cursor in the editor
    public IReadOnlyList<string> Types { get; init; } = [];  // which types it happens on
    public required string Says { get; init; }        // one plain sentence
}
```

`OpSubject.None` is the point: this runs in the library with no document, so it is safe in Design
Automation and cheap enough to run on every keystroke in the JSON editor. It is the gut check in
variant B's right-hand pane. The real data needs it: all 8 HCB types evaluate Apparent Power to 0
because MCA is blank, and nothing today says so before a load test.

### 3.3 Plan and apply, one pair for one family or many

```csharp
[Op("family.plan", OpSubject.Document, OpTouches.Geometry, Cost = OpCost.Expensive,
    Cardinality = OpCardinality.Many,
    Does = "Dry-run a patch against one or many families and return a per-family, per-step plan.")]
PatchPlanData Plan(PatchPlanRequest request, TransactRead scope, CancellationToken ct);

public sealed record PatchPlanRequest(JsonElement Patch, IReadOnlyList<FamilyRef>? Families = null);
// Families null: the patch's own `select` decides. Given: that list wins (a UI row selection).

public sealed record PatchPlanData(string PatchHash, IReadOnlyList<FamilyPlan> Families);

public sealed record FamilyPlan {
    public required FamilyBasis Basis { get; init; }
    public required string PlanHash { get; init; }             // hash of basis + patch + steps
    public Held? Held { get; init; }                           // the whole family cannot be touched
    public required IReadOnlyList<StepPlan> Steps { get; init; }
}
public sealed record StepPlan {
    public required string Step { get; init; }     // "share" | "map" | "set" | "wire" | "clean" | "sort"
    public required IReadOnlyList<Change> Changes { get; init; }
    public Refusal? Refusal { get; init; }         // this step is skipped; the others still run
}
public sealed record Change(ChangeKind Kind, string Part, string? Before, string? After);

[Op("family.apply", OpSubject.Document, OpTouches.Geometry, Cost = OpCost.Mutation,
    Cardinality = OpCardinality.Many,
    Does = "Apply planned patches. Each family is re-read and re-planned after the write.")]
PatchApplyData Apply(PatchApplyRequest request, ModelWrite scope, CancellationToken ct);

public sealed record PatchApplyRequest(JsonElement Patch, IReadOnlyList<ExpectedPlan> Expect,
    ResiduePolicy Residue = ResiduePolicy.KeepRefusedSteps);
public sealed record ExpectedPlan(FamilyRef Family, string PlanHash);

public sealed record FamilyReceipt {
    public required FamilyBasis Before { get; init; }
    public required FamilyBasis After { get; init; }
    public required int Applied { get; init; }
    public required IReadOnlyList<StepPlan> Remaining { get; init; }  // empty means converged
    public required IReadOnlyList<Residue> Residue { get; init; }
}
```

Two changes from today matter most:

1. **Refusal is per step.** In the HP patch, 17 of 42 families have a blank voltage, so the formula
   step and the connector step cannot run, but sharing, mapping, cleaning and sorting can. Variant D
   shows this as a row with two "refused" stops. Today that is a failed family.
2. **Convergence is the receipt.** After writing, the op plans again. `Remaining` empty is the proof
   the family reached the patch. No separate verify call, no trusting a count.

Merges `family.plan`, `family.apply`, `families.plan`, `families.apply` (today) into two ops.

### 3.4 Write cells

```csharp
[Op("family.values.write", OpSubject.Document, OpTouches.Metadata, Cost = OpCost.Mutation,
    Does = "Write type values and formulas to one or many families without a spec reconcile.")]
ValuesWriteData WriteValues(ValuesWriteRequest request, ModelWrite scope);

public sealed record ValuesWriteRequest(IReadOnlyList<FamilyValues> Families);
public sealed record FamilyValues(FamilyRef Family, string ContentHash, IReadOnlyList<CellWrite> Cells);
public sealed record CellWrite(string Parameter, string? Type, string? Value, string? Formula);
// Type null + Formula set: change the formula. Value is display text with units ("12.5in").

public sealed record ValuesWriteData(IReadOnlyList<FamilyValuesResult> Families);
public sealed record FamilyValuesResult(FamilyBasis After, IReadOnlyList<CellResult> Cells);
public sealed record CellResult(string Parameter, string? Type, string? Now, Refusal? Refusal);
```

**Answer to "should cell edits go through the full pipeline": no, but they share its safety.**
A cell write is a different kind of act from a reconcile: it cannot add, remove or rewire anything,
so it needs no plan. It keeps the two things that make the pipeline trustworthy: it demands the
content hash it was staged against, and it returns what Revit holds afterwards (`Now`), which may
differ from what was asked because a formula elsewhere recomputed. One refused cell does not block
the others; each comes back with its own reason. This is variants A and D's "Write to family".

Works on a loaded family in place (edit, reload into the project, one undo step), which is what
makes cross-family surgical edits one call.

Replaces `revit.apply.parameter-values` for family parameters (today; keep it for instance values).

### 3.5 Build and verify

```csharp
[Op("family.build", OpSubject.None, OpTouches.Geometry, Cost = OpCost.Expensive,
    Does = "Build a new .rfa from a spec and return it as an artifact with its residue.")]
FamilyBuildData Build(FamilyBuildRequest request, Handoff scope, CancellationToken ct);

[Op("family.verify", OpSubject.FamilyDocument, OpTouches.Geometry, Cost = OpCost.Expensive,
    Does = "Render a family across its toggle states and load it into a scratch project.")]
FamilyVerifyData Verify(FamilyVerifyRequest request, TransactRead scope, CancellationToken ct);

public sealed record FamilyVerifyRequest(FamilyRef Family, IReadOnlyList<string>? Types = null,
    IReadOnlyList<ToggleState>? States = null);  // null: every toggle on and off, largest + smallest type
public sealed record FamilyVerifyData {
    public required FamilyBasis Basis { get; init; }
    public required IReadOnlyList<LookView> Views { get; init; }   // image artifact + type + toggle state + view
    public required IReadOnlyList<Finding> LoadWarnings { get; init; }  // same Finding shape as check
    public required IReadOnlyList<ConnectorProbe> Connectors { get; init; }  // what each connector reports once placed
}
```

Merges `family.look` and `family.loadTest` (today). They are always wanted together, and a look
image is only meaningful with the toggle state and type it was taken in; one op makes it
impossible to hold a picture without knowing what it shows. `Basis` on the result is what lets the
surface say "these views are of an older build" (variant B greys the Verify station when the spec
moves). Load warnings use the same `Finding` as `family.check`, so a warning opens the same part.

### 3.6 The project's families

```csharp
[Op("families.list", OpSubject.Document, OpTouches.Metadata, Cost = OpCost.Bounded,
    Does = "List loaded families with counts, firm-parameter coverage and disk comparison.")]
FamiliesListData List(FamiliesListRequest request);

public sealed record LoadedFamilyRow {
    public required string Name { get; init; }
    public required string Category { get; init; }
    public required int Types { get; init; }
    public required int Placed { get; init; }
    public required int Parameters { get; init; }
    public required string ContentHash { get; init; }
    public DiskComparison? Disk { get; init; }   // null: no file known. Else Same | Differs(parts)
    public Held? Held { get; init; }             // open for editing elsewhere, workshared and not owned
}
```

Merges `revit.catalog.loaded-families` and `revit.matrix.loaded-families` (today). Firm-parameter
coverage is deliberately **not** a column here: it depends on which patch you ask about, so it is
the `share` step of `family.plan`. Variant A's project grid gets its "0 of 8" column that way.

### 3.7 Refusals and findings are closed sets

```csharp
public sealed record Refusal(string Code, string Says, string? Part = null, IReadOnlyList<string>? Types = null);
public sealed record Held(string Code, string Says);
```

| Code                                 | Meaning                                                               | What the person can do                        |
| ------------------------------------ | --------------------------------------------------------------------- | --------------------------------------------- |
| `basis-stale`                        | The family changed since it was read                                  | Re-read; staged edits are kept and re-checked |
| `plan-stale`                         | Plan hash no longer matches                                           | Re-plan                                       |
| `held-open-elsewhere`                | Family is open for editing in another document                        | Close it there                                |
| `held-not-owned`                     | Workshared, someone else owns it                                      | Ask, or skip                                  |
| `formula-driven`                     | Value cell of a formula parameter                                     | Edit the formula                              |
| `formula-zero`                       | Formula would evaluate to 0 or fail on listed types                   | Fill the inputs it reads                      |
| `unit-mismatch`                      | Text does not parse as the parameter's unit                           | Fix the text                                  |
| `no-such-parameter` / `no-such-type` | Name not in this family                                               | Fix the name, or use a patch to add it        |
| `connector-dangling`                 | A connector's host is hidden in a toggle state                        | Finding only; Revit cannot hide a connector   |
| `connector-unwired`                  | A connector property is a fixed value, not a parameter                | Finding only                                  |
| `map-ambiguous`                      | Two legacy parameters map to one firm parameter with different values | Pick one in the patch                         |
| `in-use-by-formula`                  | Clean would delete a parameter a formula reads                        | Step refused, family continues                |
| `unmodeled`                          | Something in the family the spec cannot express                       | Residue, never silently dropped               |

A new code is a contract change. The surface never parses `Says`.

## 4. Where cut-sheet sources live

**Recommendation: a sidecar file beside the spec, addressed by JSON pointer, hashed against the
spec, and never read by the build.** `magic-aire-hcb.json` gets a sibling `magic-aire-hcb.sources.json`.

Why not the other two places:

- **Inside `family.json`**: the build input would change every time someone corrects a citation,
  so plan hashes churn and a provenance typo could block a build. It also makes the portable spec
  carry page coordinates it has no use for.
- **Inside Work**: Work is the staged, undoable session. Sources must outlive the session, travel
  with the family in the firm's standards folder, and be readable in review. Work holds _proposed_
  sources (a queue item Pea made and nobody has kept yet), then they are written to the sidecar.

```jsonc
{
  "spec": { "file": "magic-aire-hcb.json", "contentHash": "8f2c1d0…" },
  "documents": [
    {
      "id": "hcb-submittal",
      "file": "HCB-Submittal.pdf",
      "sha256": "…",
      "parse": { "by": "llamaparse", "job": "…", "pages": 13 },
    },
  ],
  // A table is read once. Letters get their meaning here, per table, never globally.
  "tables": [
    {
      "id": "p6-dims",
      "document": "hcb-submittal",
      "page": 6,
      "title": "Dimensions HCB30-40",
      "region": { "x": 113, "y": 243, "w": 260, "h": 43, "from": "block", "block": 61 },
      "rows": { "HCB30 HCB40": ["HCB 30", "HCB 40"] },
      "letters": {
        "J": { "means": "supply opening height", "fills": "/parameters/Supply Opening Height" },
        "L": { "means": "supply opening, up from bottom", "fills": null },
      },
    },
  ],
  // One entry per value that has a source. Absence means ungrounded, and the surface says so.
  "values": {
    "/types/HCB 40/Supply Opening Height": {
      "kind": "cited",
      "table": "p6-dims",
      "letter": "J",
      "row": "HCB30 HCB40",
      "printed": "16.3",
      "region": { "x": 300, "y": 271, "w": 20, "h": 14, "from": "refined" },
    },
    "/types/HCB 40/Supply Opening Top Offset": {
      "kind": "derived",
      "from": ["p6-dims/C", "p6-dims/J", "p6-dims/L"],
      "says": "34 − 16.3 − 9.7",
    },
    "/types/DHWHSA036/Clearance Side Depth": {
      "kind": "estimated",
      "says": "scaled from the undimensioned plan on 3230 p.12",
      "by": "pea",
    },
  },
}
```

Rules that keep it honest:

- **Four kinds, closed:** `cited`, `derived`, `estimated`, and absent (ungrounded). Formula-driven
  values need no entry; the spec already says so.
- **A cited entry stores what the sheet printed.** Whether it still agrees with the spec is computed
  on read, never stored, so an edit to the value turns the mark to "sheet differs" by itself. (The
  prototype does exactly this: staging 61.5 over a cited 60.6 raises the mark with no extra state.)
- **A region says where its box came from.** `from: "block"` is LlamaParse's own box (the real data
  gives one box for a whole table); `from: "refined"` is a tighter cell box found afterwards. The
  surface draws them differently so nobody mistakes a guess at a cell for the parser's output.
- **Letters belong to a table.** The HCB sheet prints J as top offset on p.5 and as height on p.6,
  and A to D as cabinet dimensions on p.6 but clearances on p.7. A global letter map is the bug.
- **The sidecar pins the spec's hash.** Renaming a type or parameter makes pointers dangle; the
  reader reports dangling entries as findings and never drops them.

Host boundary: the sidecar is a file the Host reads and writes (`sources.read`, `sources.write`,
Host-side Reads and Work like any other standards file). Revit never sees it. PDF parsing is a Host
job too (`cutsheet.parse` → pages, blocks, boxes, cached by PDF hash), so none of this needs a
Revit session and all of it works with no model open.

One more Host read is worth having: `cutsheet.locate(document, page, text, near?)` returns tighter
boxes for a printed value inside a block. That is how `refined` regions get made without a person
drawing rectangles. In the prototype these boxes were measured by hand from the page image.

## 5. Host: what is Work, what is a Read

| Thing                                                                  | Where                                     | Why                                                               |
| ---------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| Staged cell edits (who staged, against which basis)                    | Work                                      | Undoable, shared between person and Pea, shown bold until written |
| Staged spec edits (the JSON draft)                                     | Work                                      | Same; `family.check` runs against the draft                       |
| Proposed sources and letter readings awaiting a verdict                | Work                                      | Variant C's queue is literally this list                          |
| A patch being authored                                                 | Work, then a file in the standards folder | A patch is firm intent and must be reviewable                     |
| Spec, sources sidecar, patch files                                     | Host files                                | Portable, diffable, no Revit needed                               |
| `family.read`, `families.list`, `family.plan`, `family.verify` results | Host Reads keyed by basis                 | A changed basis invalidates them; the surface shows "older build" |
| Receipts                                                               | Durable artifacts beside the run          | Evidence stays host-owned                                         |

Writes that leave Work for Revit are exactly three: `family.values.write`, `family.apply`,
`family.build`. None is one of the two held acts (synchronize, overwrite/discard), so Pea may run
them; the person keeps undo and Stop. Applying to a loaded family reloads it into the project,
which overwrites the project's copy of that family: that is one undo step and should stay Pea-runnable,
but it is worth an explicit ruling against ADR 0038 / 0052 before building.

## 6. The firm's old patch files

The firm's `CmdFFMigrator` files (`BASE`, `HP`, `Fan`) carry the intent; the modern shape is
`{ select, patch, run }`. Proposal: **translate once, by tool, and delete the old reader.**

| Old key                            | Becomes                                                                   | Step  |
| ---------------------------------- | ------------------------------------------------------------------------- | ----- |
| family name list / category filter | `select.families` / `select.category`                                     | —     |
| `$include` APS parameter filters   | `patch.sharedParameters` (resolved list, with the include kept as `from`) | share |
| `$include` mapping data            | `patch.map`: `[{ to, from: [names in priority order] }]`                  | map   |
| `SetKnownParams`                   | `patch.parameters[name].formula` / `.value`                               | set   |
| `MakeElectricalConnector`          | `patch.connectors["electrical-…"]` with wired properties                  | wire  |
| `CleanFamilyDocument`              | `run.clean: { unusedParameters, purge }`                                  | clean |
| `SortParams`                       | `run.sort`                                                                | sort  |

- `$include` survives as authoring sugar, resolved by the Host before the patch reaches Revit. The
  plan records the resolved content hash, so a changed include file makes the plan stale.
- Steps have a fixed order (share → map → set → wire → clean → sort) and a fixed name. The order is
  part of the contract because later steps depend on earlier ones (a formula cannot be set on a
  parameter that has not been shared yet).
- One translator op, `patch.translate` (Host, no Revit), turns an old file into a new one and lists
  anything it could not express. The prototype's `modernize()` in `fleet.ts` is a sketch of it.
  **Unverified:** the include files were not in the samples, so the mapping table shown in variant D
  is a labelled stand-in.

## 7. Pea workflows

**"Here is a manufacturer PDF, build me a clean firm-standard family and show me the gut check."**

1. `cutsheet.parse` (Host) → pages and blocks.
2. Pea reads the tables and proposes letter readings and values into Work, each with a region.
   Nothing is in the spec yet. Pea marks what it scaled or assumed as `estimated`, in the same call.
3. `family.check` on the draft, no Revit. Pea fixes what it can and reports the rest by code.
4. The person opens the proof sheet (variant C): keep or drop each proposal with one key, fix a
   letter reading by picking a different parameter. This is the only step that needs a person, and
   it is minutes, because every claim sits on the page it came from.
5. `family.build` → `.rfa` artifact + residue. `family.verify` → views per toggle state, load
   warnings, connector probes.
6. Pea reports: built, N cited / N estimated / N ungrounded, findings by code, with the views.

Pea needs four op calls and no script. The op results carry everything it reports.

**"Standardise the heat pumps in this project."** `families.list` → `family.plan` with the firm
patch → Pea reports held families and refused steps by code, then `family.apply` with the plan
hashes. The receipt's `Remaining` is its proof. Pea does not need to ask before applying.

**"Set the control box width to 8.5 on every HCB type."** `family.read` (basis) →
`family.values.write`. One call each. Pea reports `Now` values, including any that a formula changed.

**What makes this good for Pea specifically**

- Every result names its basis, so Pea can tell stale knowledge from current without re-reading.
- Refusals are codes with the part and the types attached, so Pea can act on them without parsing prose.
- `family.check` is free, so Pea can iterate a spec many times before spending a Revit turn.
- Uses and toggle effects come from the library, so Pea's picture of the family is the same one the
  surface draws.

## 8. Ops to delete or merge

| Today                                                           | Fate                                                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `family.capture`, `families.capture`                            | Merge → `family.read`                                                                                                      |
| `family.plan`, `families.plan`                                  | Merge → `family.plan` (many)                                                                                               |
| `family.apply`, `families.apply`                                | Merge → `family.apply` (many)                                                                                              |
| `family.look`, `family.loadTest`                                | Merge → `family.verify`                                                                                                    |
| `family.build`                                                  | Keep; no longer needs an open document                                                                                     |
| `family.open`, `family.temporary.acquire`                       | Delete from the public catalog. `FamilyRef` says which family; acquiring and releasing a document is the op's own business |
| `revit.catalog.loaded-families`, `revit.matrix.loaded-families` | Merge → `families.list`                                                                                                    |
| `ducts.family-patch`                                            | Delete; it is `family.apply` with a duct patch                                                                             |
| `revit.apply.parameter-values`                                  | Keep for instance values only; family parameters move to `family.values.write`                                             |
| `revit.matrix.parameter-coverage`                               | Delete; it is the `share` step of a plan                                                                                   |
| `revit.catalog.parameter-evidence`                              | Review against the sources sidecar; likely the same idea under another name                                                |

Net: thirteen public ops become seven (`family.read`, `.check`, `.plan`, `.apply`,
`.values.write`, `.build`, `.verify`) plus `families.list`, and four Host-only ones
(`cutsheet.parse`, `cutsheet.locate`, `sources.read/write`, `patch.translate`).

## 9. Not known

- Whether Revit can edit and reload a loaded family fast enough for a cell write across 40 families
  to feel surgical. Needs a measurement on a real project before `family.values.write` is promised
  for loaded families.
- Whether formula evaluation outside Revit can match Revit closely enough for `family.check` to be
  trusted. The prototype's evaluator covers `if/and/or/not/sqrt` and arithmetic and reproduced the
  real specs' values, but unit coercion and rounding were not tested against Revit.
- Whether `cutsheet.locate` can find cell boxes reliably. The prototype's cell boxes are hand-measured.
- The disk comparison in `families.list` needs a rule for _which_ file is "the" file for a loaded family.
