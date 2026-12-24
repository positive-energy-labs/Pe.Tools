---
name: profile-document
description: Find what makes a Revit model heavy or slow with the document-profiler Pod. Run its censuses by key, read the rows, and leave the finding on its Page. Use when asked why a model is slow, what could be deleted, which mechanical plans are unsheeted, what a read of this model would cost, or to profile a document.
---

# Profile a document

The Pod `document-profiler` is a tool: it works on any model. Its scripts are entrypoints, so you and its Page run the same code by the same key and get the same answer.

## Keys

Run all scripts with `pe_do` and the document key. On success read `result.response.data` and follow its `artifact` for full evidence. Relay a `refused` reason verbatim.

| Key | Effect and result |
|---|---|
| `script:@document-profiler/src/MechanicalPlanCensus.cs` | Lists mechanical plans with `uniqueId`, `name`, `level`, `sheets`, `directlyUnsheeted`, `noRelatedPlacements` and `dependents` |
| `script:@document-profiler/src/Profile.cs` | Groups elements by `category`, `family` and `kind`, largest `observedCount` first |
| `script:@document-profiler/src/ReadCostCensus.cs` | Reports measured, sampled or projected findings |
| `script:@document-profiler/src/DeletionExperiment.cs` | Compares deletion and control trials and checks restoration |
| `script:@document-profiler/src/SaveVariant.cs` | Commits deletion before Save As. A failed save can leave the copy modified |
| `script:@document-profiler/src/ViewOpenProbe.cs` | Switches views and checks restoration |

## Input

Options are `input` names. Leave a name out to keep the default.

- `MechanicalPlanCensus.cs`: `budgetSeconds` (45).
- `Profile.cs`: `maxElements` (10000, at most 20000), `budgetSeconds` (45, at most 300), `samples` (5, 3 to 15).
- `ReadCostCensus.cs`: `censusBudgetSeconds` (180), `firstTouchSample` (1000), `categoryWalk` (5000), `orientationSample` (2000), `obbSample` (200), `fidelitySample` (500), `chunk` (250), `seed` (20261027). Set `input.timeoutSeconds` at least 60 above the budget and allow enough time for the outer `pe_do` call.

For a smaller sample, use `pe_do({ key: "script:@document-profiler/src/Profile.cs", documentKey, input: { input: { maxElements: 2000 } } })`.

A value out of bounds throws with the bounds in the message. Rows are capped at 200; `rowsListed` says how many came back, and the artifact holds the rest.

## Procedure

1. **Target.** Confirm the Page is open on one document, the target in its address. If it is not, say so and stop; never pick one.
2. **Read.** Run `MechanicalPlanCensus.cs` or `Profile.cs` with `pe_do`. Use `ReadCostCensus.cs` to measure the cost of reading a model. Omit `rollback` because a preview group can skew the measurements. The census starts no transaction and stops if the modified flag changes.
3. **Report what the rows say and no more.** A count is inventory, not cost. `null` in a row means unknown, not no. An unsheeted parent plan can have sheeted dependents, so `directlyUnsheeted` alone never means unused; `noRelatedPlacements` is the stronger reading. Name the document title and the time with every number.
4. **Leave the finding.** Put a short conclusion, with its time, in the Page's note so the person sees it there marked as yours (next section).

## The Page

`page:@document-profiler/pages/profile` is where a person runs the same keys with the same inputs. Its results stay on that screen until it reloads and you cannot read them: run the key yourself to get the same rows.

What the Page keeps is the Pod's Work for that model, `route:document-profiler`. You and the person share it.

- The number cells carry the input names above. `pe_read route:document-profiler` with the document key answers the ones that are set, under `doc.<name>.edit`. Pass them as `input` when you run a census for that person; a cell that is not set keeps the script's default.
- `note` is one text for the next reader. It is replaced whole, so read it first and keep what the person wrote.
- Edit with `pe_do({ key: "route:document-profiler.edit", documentKey, expectedRevision, input: { edits: [{ target: { at: "cell", product: "document-profiler", cell: "note" }, value: "<text>" }] } })`. An open Page shows it at once. Never copy a script's rows into a cell.

## Experiments

The three experiments delete elements, save a file or switch the active view. They ship disabled and refuse until `src/Settings.cs` names a disposable copy, its original and the acknowledgement sentence, and the bound document is that copy. Input cannot arm them. Never edit `Settings.cs` to enable one on a document the person has not called a disposable copy in this conversation, and never run one to see what happens. When one refuses, relay its words.

After a deletion experiment, no winner is proven by one run: require a benefit above the control variation on every trial, and keep API time, drawing and RAM as separate outcomes.

## Changing the Pod

Copy it under a new manifest id first; never edit `document-profiler` in place. To add a census: write `src/<Name>.cs`, read options with `Arg<T>(name, fallback)`, answer `Result(new { status, rows = ... })`, declare its `sourcePath`, `name` and `description` in `pod.json` entrypoints, declare a cell for each new input name, and add one row to `RUNS` in `pages/profile/index.html`.
