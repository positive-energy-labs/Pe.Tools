# Standalone duct studies

Import `@pe/ducts-domain` in the workspace. From the repository root, `pnpm --dir ts bundle:ducts-domain` emits `ts/products/ducts/domain/dist/ducts-domain.mjs`. Copy that one module beside a Node script or serve it to Chromium as ESM. It reads no files, contacts no Host and saves no state.

Start with a decoded `ducts.snapshot.walk` response and the resolved criteria base. Use `FIRM_SEED` for a study with the engine defaults. Supply measured fitting grids via `toGrids` where available. An empty grid set leaves missing prices visible.

```js
import * as ducts from "./ducts-domain.mjs";

function study(reading, fan, firm, grids, autoJoinGapIn) {
  const snapshot = ducts.toCapture(reading);
  const run = {
    criteria: { autoJoinGapIn },
    criteriaMeta: { autoJoinGapIn: { by: "human", ref: "study:gap" } },
  };
  const inputs = ducts.resolveInputs({ snapshot, firm, run });
  const { fans, suggestions } = ducts.suggestRoster(snapshot, [], ducts.rosterInputs(inputs));
  const roster = [...fans, ...suggestions];
  if (!roster.some((p) => p.unitId === fan.unitId && p.portIndex === fan.portIndex))
    throw Error("Fan port absent from this roster");
  return ducts.buildCalc({ snapshot, fan, inputs, roster, grids });
}
```

Compare 3 and 4 inches with the same reading and exact `{ unitId, portIndex }`. Keep each result’s `basis` with its input sources. Only a complete claim supplies `totals.requiredEspInWg` for selection. The separate assumed pressure cannot fill a missing result. Use `solve` and `materials` for standalone friction loss.

A historical unresolved peer stays unresolved. Preserve the observed reading and label any vacancy scenario separately with the assumed connector IDs and its own C# `DuctHealth.Assess` issues and tolerances for that exact graph. Changing a peer alone supplies no measured neighborhood. The auto-join criterion never changes the 3-inch physical repair limit.
