# Equipment sizing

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

## Owed

- Write recorded values to Revit parameters, with a preview, read-back and put-back. Type parameters are a normal case there.
- Units built as in-place families are not listed, because the loaded-families read leaves them out.
- The unit list asks Revit for the English category name "Mechanical Equipment", and runs one instance read per family. Neither has been timed or tried on a live model.
