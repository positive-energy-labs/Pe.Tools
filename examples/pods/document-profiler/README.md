# Document profiler

Find suspects, test them on a copy, recommend only measured improvements. Requires Revit 2024+.

**A large element count is a clue, not a cost.** One complex object can matter more than thousands of simple ones. Unsheeted parent views can have sheeted dependents, so unsheeted does not mean unused.

## Start here

Open the Page `pages/profile` (key `page:@document-profiler/pages/profile`), open it on a document, and press a census button. Each run is kept on the Page with its document, time and who ran it, and its rows are drawn as a table. A number box left blank keeps the script's default.

Or ask Pea. Each script is an entrypoint with its mode declared in [pod.json](pod.json), so the Page and Pea run the same key:

- `script:@document-profiler/src/Profile.cs` (ReadOnly): inventories, repeated API timings and whole-process memory observations. Input: `maxElements`, `budgetSeconds`, `samples`.
- `script:@document-profiler/src/MechanicalPlanCensus.cs` (ReadOnly): mechanical working views. It preserves the distinction between parents and their sheeted dependents. Input: `budgetSeconds`.

Options are read with `Arg(name, fallback)` in [Settings.cs](src/Settings.cs), the one home of each default. The answer carries up to 200 `rows`; the artifact file it names holds everything. [skills/profile-document/SKILL.md](skills/profile-document/SKILL.md) tells Pea the keys, the inputs and what the Page records.

These reads identify candidates. They do not measure element RAM or finished drawing.

## Revit read cost census — why it exists

Before designing a read around a model, run `script:@document-profiler/src/ReadCostCensus.cs` with **NoTransaction** permission. It starts no transaction and stops if the document becomes modified. It writes `read-cost-census.json` and a short `read-cost-census.txt`. Its sample sizes are input too (`censusBudgetSeconds`, `firstTouchSample`, `categoryWalk`, `orientationSample`, `obbSample`, `fidelitySample`, `chunk`, `seed`). A document pinned by a person allows ReadOnly scripts only, so run this one from a thread that holds the document. Every row says whether it is measured, sampled or projected, and each section records its own seconds and Revit private-bytes change.

It guards five lessons from a week of reading Chadds:

- **Run the control first.** Baseline is taken after the Pod compiles. Read the cost of our reads against it, never against the process total.
- **Cost follows the elements walked**, not volume, triangles or radius. The first-touch slope times the element count is the projected cost of a full walk.
- **Orientation is per element.** One frame per link hid a 45° wing, and world boxes drew it as squares.
- **Centre lines, CAD and insulation are not geometry.** Count them before they become context.
- **A stand-in model must name what it lacks** (links, walls, wings, meshes) before it decides a look or a cost.

Score any scene artifact with no Revit connection (stdlib, deterministic):

```powershell
python -I tools/scene_readability.py "$env:LOCALAPPDATA/Positive Energy/Pe.Tools/cache/space-scenes/<hash>.bin"
```

It reports square-in-plan context boxes, box sizes, context by category, noise categories and run bearings. `verdict` judges only how the captured geometry reads; a clean verdict is not proof that the scene reads. `coverage` says what the scene could not see: `complete`, or `partial:` with unread sources, deferred geometry reads and any acquisition-budget cut (`coverageGaps` and `unreadSources` hold the counts). Read both. Method and history: [docs/features/spatial/READING-REVIT.md](../../../docs/features/spatial/READING-REVIT.md).

## Read existing journals

From this Pod's folder:

```powershell
python tools/journal_profile.py "C:/path/to/journal.txt" "C:/existing-folder/new-report.json"
```

The offline companion needs no Revit connection or Computer Use. It creates a new JSON file and refuses overwrite.

It separates **view creation, geometry updates, drawing and journal idle**, with source line numbers. Timings overlap: do not add them. Missing or ambiguous measurements stay unknown. First observed does not mean cold; idle does not mean finished pixels. Verified against Revit 2025.4.6 journals.

## Test a deletion

Experiments ship disabled. Configure [Settings.cs](src/Settings.cs) on an acknowledged disposable copy: exact copy/original paths, candidate UniqueIds and the same preserved elements/views across trials. These stay source on purpose: input cannot arm an experiment. The Page has a button for each, with its warning beside it, and never runs one on its own.

- [DeletionExperiment.cs](src/DeletionExperiment.cs): compare sham, deletion and restored controls. Record dependencies Revit also deletes. Require repeated benefit above control variation.
- [SaveVariant.cs](src/SaveVariant.cs): save a new deletion variant for fresh-process comparisons. Save/reopen behavior and RAM savings still need native proof.
- [ViewOpenProbe.cs](src/ViewOpenProbe.cs): time activation, refresh and zoom API calls, then check state restoration. These are not drawing-completion times.

All three require **NoTransaction** permission. Read their guards before enabling them. RAM comparisons require matched variants in fresh processes; rollback does not reset caches or allocations.

**Chadds result: no deletion winner is proven for mechanical-plan opening or navigation.** The GUI trial had CU/load interference. Keep API speed, drawing phases and RAM as separate outcomes.

Implementation details are in the linked source. Repository tests: `python -I tools/tests/test_journal_profile.py` and `python -I tools/tests/test_scene_readability.py`.
