# Hydronic Pod

Sizes the pipes of one hydronic piping system against a velocity limit and a friction limit. Open `page:@hydronic/pages/sizing` on a project.

- **Limits** are settings with no default. Until you, the project or the firm set both, the Page sizes nothing, shares nothing with other Pods and names the one that is missing. An edit on the Page is a draft of your own setting; save it in Settings.
- **Choices** are one diameter per pipe, kept for each model on your computer. Choose on the Page or type in the grid beside it. Record shares one with coworkers through the project folder, with your reason and the flow and smallest diameter that fits it was based on; Use takes theirs. When either value changes, the row says Needs review and what changed.
- **Apply** reads the system again and stops if anything differs from what you were looking at. Otherwise `pages/sizing/Heal.cs` runs once, writes every chosen diameter in one Revit undo step or none, and the Page reads the system again. Until that read succeeds, other Pods get no results. Choices stay after they are applied.
- **Reading** is by hand: an edit in Revit marks the results old, and Read system refreshes them. A system is read whole or refused; above 16,384 members it is never sized in part.
- **Other Pods** can consume two readings with a row for each pipe. `hydronic.pipe-demand` has what the pipe needs: flow and smallest diameter that fits. `hydronic.pipe-sizing` has how it performs: diameter in the model, diameter it was sized at, velocity, friction and the result. Recorded choices are based on the first only, so applying one does not ask for a review.

The Page reads `mep.system.members` for the pipes and `mep.segment.sizes` for the sizes they come in. `pages/sizing/size.mjs` holds the arithmetic: water at 60 °C, commercial steel. Pump head counts pipe friction only and assumes a tree, not a loop. The Page opens on the first piping system each time. Choices made in another system stay in the grid under their UniqueId and are not applied from this one.
