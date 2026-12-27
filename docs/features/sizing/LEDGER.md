# Equipment sizing

## Sizing workflow is not agreed — prominently owed

- **2026-12-25 — Owner stopped further Sizing UX/product work until designed together (`engineering-20261225`).**
  - Owner on pre-placement / Place-in-Revit flow: *"still bad. picking and placing should only happen in revit. like how would we made the tool work on an existing project too? It sounds like we're fundamentally misaligned on ux so lets not distract. prominently owe it"*
  - Owner on real-world equipment placement timing and mistakes: *"yes almost always. tho often family is choesn on accident (you hit ME and forget to choose new fam)"*
  - **Open question to settle with the owner before any more Sizing work:** starting from a project whose equipment is already placed, what does an engineer open Sizing for, and what does it tell them?
  - **Input (not a plan):** the withdrawn pre-placement equipment-identity shape (`engineering-20261225` `wave/4-sizing-pre-place-shape.md`) and the parked Sizing write branch (`e4/sizing-write` Commit 2 at `97d00ae0f6`, unmerged). Neither is approved or scheduled; both are reference input only for the design session with the owner.
  - **What is on `main`:** the initial `/sizing` page (`e4/sizing-core`), which starts from mechanical units already placed in Revit and records unit-match, selection, and load overrides with R19 basis. `J-sizing` in real Revit is owed with the redesign (not failed).

## Decided

- 2026-12-25: Pe ships no Manual S limits or tables. The firm types its own low and high limits in Settings. A blank limit gives a percentage and no verdict, because a unit that looks approved by a limit nobody set is worse than no answer.
- 2026-12-25: Sensible, latent and heating are each compared on their own, and total cooling is a fourth line that never says "short". A unit can cover total cooling and still miss latent.
- 2026-12-25: Spare latent capacity is not counted toward sensible. The page says so when it would matter, so the engineer can decide.
- 2026-12-25: Latent is always the report's own figure. The page says when it holds a return-air credit someone typed, and how much. A setting that replaced that credit with a calculated one was built and removed before landing, because the firm engineer has not confirmed the rule.
- 2026-12-25: One function, `judgeUnit` in the sizing domain, returns everything Pe has to say about a unit as one ordered list. The status is the first finding that has one, the refusal is the first that blocks, and the page and the host decide neither. Four separate walks over the same conditions could disagree, for example "Recorded" beside a refusal.
- 2026-12-25: Imported loads are used whenever a report is chosen, even if it cannot be read here. Falling back to calculated loads would swap the engineer's report for ours without anyone asking.
- 2026-12-25: A recorded choice keeps the loads it was made against. The host works the loads out again on each read and says what moved. It never changes the choice.
- 2026-12-25: The page clears a unit's staged cells after it records them. The host treats a staged value equal to the recorded one as not staged, so a missed clear is harmless.
- 2026-12-25: A recorded choice cites its cut sheet by file name, page and SHA-256, never by path. Decisions live in the shared project folder, and a local path can hold a user or client name. A typed path is the recorded sheet when its contents have the cited hash, or when it cannot be read and has the cited file name.

## Tried & rejected

- 2026-12-25: Choosing equipment in Pe before Revit placement and driving Revit placement from Pe (`e4/sizing-pre-place` / Place in Revit) — withdrawn before coding by owner ruling above; picking and placing happen only in Revit, and Sizing must work naturally on projects whose equipment is already placed.

## Owed

- **Sizing workflow redesign with the owner** (see top section) and end-to-end Revit journey `J-sizing` once the workflow is agreed.
- Write recorded values to Revit parameters, with a preview, read-back and put-back (parked at `e4/sizing-write` Commit 2 `97d00ae0f6`, pending both the Sizing workflow redesign and the shared parameter write/put-back layer). Type parameters are a normal case there.
- Return-air latent credit (`E-SIZE-R42`): confirm with a firm engineer whether/how return-air latent credit applies in Manual S sizing before adding a setting.
- Units built as in-place families are not listed, because the loaded-families read leaves them out.
- The unit list asks Revit for the English category name "Mechanical Equipment", and runs one instance read per family. Neither has been timed or tried on a live model.
