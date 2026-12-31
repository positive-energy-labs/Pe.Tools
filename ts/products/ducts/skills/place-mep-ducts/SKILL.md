---
name: place-mep-ducts
description: Lay out ductwork in Revit - rough in a supply, return, or exhaust trunk on a level, branch to air terminals, draft a collision-free layout the user can refine, then commit real ducts and fittings. Use for lay out ductwork, run a duct, rough in supply on a level, route duct to these terminals, duct clash check, stage placeholder ducts to drag before committing.
finds: lay out ductwork, run a duct, route ducts, draw ducts, connect diffusers, unit to diffusers, fan to louver, duct layout, run a trunk, branch ducts, lay out the exhaust, ways to get from, ductwork, clash check ducts, stage plan, drag duct, placeholder, review before commit, work.stagePlan
---

# Lay Out MEP Ducts: DECLARE -> SOLVE -> DRAFT -> DIFF -> COMMIT

You do not hand-draw ducts. You DECLARE intent as JSON; the Pe.Revit.Placement library routes each path with Pe.Space (clearance against every element and loaded link in the corridor) and DRAFTS native placeholder ducts (visible; the user can drag them); you read the report and a plan image, refine the intent, re-SOLVE and read the DIFF; when it is clean you COMMIT real connected ducts and fittings. Use these five words with the user and repeat them when reporting.

## Staged placeholder workflow (`StagedPlan`: draft -> drag -> review -> commit or discard)

When the user wants placeholders they can inspect or drag before building real ducts (or whenever you stage a placement plan for review), drive the `StagedPlan` verbs through `host("actions.admit", { body: { id: crypto.randomUUID(), key, target, input } })` and wait with `host("actions.read", { query: { id, wait: "30000" } })` (after scouting the level with `new DuctPlacer(doc, level).Scout()`):

1. **Stage (`work.stagePlan`)**: call `key: "work.stagePlan"` with `input: { kind: "placement", payload: { level, intentJson } }` (omit `intentJson` to inspect an existing draft; pass `expectedGeneration` to pin a re-solve). Revit solves and draws draggable `OST_PlaceHolderDucts`, and the settled receipt stores `stagedPlan` (`planId`, `keepProof`, and the solved revision).
2. **Drag & re-review (`work.updatePlan`)**: any drag or model edit advances `changeRevision`, so `work.commitPlan` and `work.discardPlan` refuse the stale `planId` before touching Revit. Call `key: "work.updatePlan"` with `input: { kind: "placement", planId }` to read the same generation's moved placeholders and mint a fresh `planId` pinned to the dragged geometry.
3. **Commit or discard (`work.commitPlan` / `work.discardPlan`)**: call `key: "work.commitPlan"` with `input: { kind: "placement", planId }` to verify the reviewed geometry and convert + Keep in one transaction, or `key: "work.discardPlan"` with `input: { kind: "placement", planId }` to remove the staged placeholders.

## Direct one-shot script path

When the user asks to rough in and build directly without pausing to drag placeholders, run Pe.Revit.Placement with run({ language:"cs", documentKey, source:scriptContent, mode:"commit" }). Scout reads directly. ExportPlan writes an image. Wrap Solve, Commit, SolveAndCommitIfClean, Keep, Cleanup and Verbs().Commit in Transact. Use WriteLine for text reports.

    using Pe.Revit.Placement;
    var place = new DuctPlacer(doc, "L3");   // level name or id; plan and 3D views auto-resolve
    WriteLine(place.Scout());                 // recon: terminal ids, connector z, existing duct band, level convention

## Clarify before declaring (ask, do not guess)

1. Level, system (Supply Air / Return Air / Exhaust Air), and zone: which rooms, from where to where.
2. Trunk size (default 12x8 in) and elevation above the level (default 9 ft centerline). Scout prints the level's existing duct band - match it or dodge it deliberately, and say which.
3. Terminals to serve, and connect vs near: in finished models terminals are already fed, so drops end about 1.8 in short (near-connect). That is the expected, correct outcome, not a failure. The bound is 6 INCHES: any path end more than 6 in from the connector it serves is unfinished routing, not a stub - never call it done, and never round a missing vertical leg down to a stub.
4. Where the air comes from or goes to: if an endpoint is equipment (fan, AHU), its connector has its own z - Scout prints it. A trunk at elevationFt does not descend to equipment by itself. Either run the trunk band at the equipment connector's z, or close the vertical with the Verbs session (StartAt at the equipment XY, RiseTo the trunk z, Toward the run). Check the reported endpoint z against your trunk z BEFORE calling anything connected.
5. Keep-outs (shafts, pads, future equipment) become constraints.keepOut boxes.

Hand back when the user wants specific fitting families, sloped or insulated duct, sizing calcs, or edits to EXISTING ducts. This ability only places new PEA-TK-PLACE-tagged geometry. Stop and ask when the same intent fails twice - show the refusal diagnosis verbatim.

## The loop - THREE scripts, not ten

Tool calls are your scarcest resource: each one costs a full round trip, and a placement that spreads intent-probe-solve-commit across separate calls will run out of turn before it commits. The library is in-process, so everything after recon fits in ONE script.

1. SCOUT once per level (read-only). Endpoints and terminal ids come from Scout, NEVER from an image. Do not export or read images during recon.

    using Pe.Revit.Placement;
    WriteLine(new DuctPlacer(doc, "L3").Scout());

2. PLACE in one transaction. Fill in the intent and run this script.

    using Pe.Revit.Placement;
    string intent = """
    { "name": "run1", "system": "Exhaust Air",
      "trunk": { "size": "10x6", "elevationFt": 9.0, "from": [384.5, 660.9], "to": [340.0, 665.0] },
      "branches": { "sizeIn": 6, "terminals": [6085577, 6612609], "connect": true } }
    """;
    var place = new DuctPlacer(doc, "L3");
    Transact("Place ducts", () => WriteLine(place.SolveAndCommitIfClean(intent)));
    // A clean draft converts and is kept. Check the report for the plan path or export failure.

3. ITERATE or VERIFY. Refused or dirty: edit ONE lever in the intent (elevation first) and re-run script 2 as-is. Committed: use look({kind:"image",path}) on the exported plan once to confirm, then report. That is the whole loop.

Placement uses subtransactions. SolveAndCommitIfClean can return NOT COMMITTED and retain the draft when conversion fails. A PlacementRefusedException escaping Transact rolls back that transaction. Earlier commits can survive. For one undo entry and rollback on an escaping exception, wrap the transactions in TransactGroup. Check changes.kept and read back the model. Commit converts the placeholders that are IN THE MODEL (user hand-drags honored) into real ducts, elbows, takeoffs, and terminal connects. It then verifies from the connectors that every branch is one physical chain from its end through its elbows and takeoff to the trunk, and that each terminal joint holds, and rechecks clearance. A refused conversion rolls back to the draft. Resizing a placeholder or changing its System Type makes the draft stale: re-solve. A converted draft stays replaceable by the next Solve until Keep(); a second Commit refuses. Keep() retags the committed increment's recorded members PEA-TK-DONE and releases them so the next Solve does not replace them; it refuses a draft that is not committed yet. Cleanup deletes the current draft's recorded members (kept ones stay). Use Transact("Clear draft", () => place.Cleanup());

Bias to a thin first commit: get ONE collision-free draft committed rather than perfecting elevations and clearances first. Refine after the user sees something real. A clean rough-in beats a perfect un-committed plan, and it fits the time you have in one turn.

Commit is a checkpoint, not a finale. On multi-part work (trunk plus branches, several rooms, a vertical leg to equipment) commit each part as soon as its report is clean, call Keep() to lock it in, then Solve the next part - Solve REPLACES the current draft's recorded members, so an increment you committed but did not Keep() is wiped by the next solve. Kept elements survive interrupted sessions and become ordinary obstacles for later solves; re-solve-to-replace only works on the increment you have NOT kept yet. If you are running out of time, commit and Keep what is clean and report exactly what remains, with the ids you would start from.

## The intent (model feet; sizes inches; unknown fields warn; bad values name valid options)

    {
      "name": "L3-west-supply",
      "system": "Supply Air",
      "trunk": {
        "ductType": "Rectangular Duct: Mitered Elbows / Taps",
        "size": "12x8",
        "elevationFt": 9.0,
        "from": [-98, 1.5],
        "to": [-40, 1.5]
      },
      "branches": {
        "ductType": "Round Duct: Taps",
        "sizeIn": 8,
        "terminals": [1441161, 1442230],
        "connect": true
      },
      "constraints": {
        "clearanceIn": 2,
        "maxBends": 8,
        "gridFt": 0.5,
        "keepOut": [ { "name": "future shaft", "min": [-70, 0], "max": [-66, 4] } ]
      }
    }

trunk.elevationFt is CENTERLINE feet above the level; match Scout's duct-band line. trunk.from/to are [x,y] model feet or an element handle. terminal ids come from Scout.

## Reading the report (route grammar)

- Every path line ends CLEAR, BLOCKED, or UNKNOWN. Only CLEAR is proven clearance.
- BLOCKED: the body, an elbow's reserved bend box, or its clearance hits something. The line names the reason and the blocker (category and element id, a linked element, a keepOut by name, or the planned trunk). Move the run off it: trunk.elevationFt first, then a keepOut or endpoints.
- UNKNOWN: Space could not prove clearance - a hand-dragged diagonal run (drag it square or re-solve), separation within coordinate precision, or a link it cannot read in full (unloaded or nested). Never call UNKNOWN clear.
- Every element and every loaded link in the corridor is an obstacle; there is no avoid list. Kept increments are obstacles too. The report never lies by omission - trust it over your own guess about clearance.
- ENDPOINT GAP means the trunk does not physically reach an element you declared as from or to - the run is unfinished no matter how clean the verdicts read. Apply its fix line (elevationFt or a Verbs riser) before calling anything connected; gap OK (stub range) is the done state.
- TRUNK REFUSED (Solve) names the verdict, reason, and blocker of the best rejected route; nothing is drafted and the previous draft stays. A refused branch is skipped and the draft is marked incomplete, so it will not auto-commit. Fix cheapest-first: trunk.elevationFt (z is the lever - most conflicts are elevation problems), then a keepOut, then endpoints, then maxBends, and only last clearanceIn.
- Commit rechecks the converted ducts as they stand in the model (hand drags included) and every real elbow against its reserved bend box; any BLOCKED or UNKNOWN refuses with COMMIT REFUSED and rolls back to the draft.
- DIFF lines (z 41.17->40.17, verdict BLOCKED->CLEAR, len +1.8 ft) are the steering feedback - quote them when asking the user for a decision.

## Verbs escape hatch

For interactive nudging or diagnosing a single leg, use the fluent session (StartAt, Toward, RiseTo, BranchTo, then Preview or Commit) from new DuctPlacer(doc, level).Verbs(). Same verdict voice, same marker, same draft medium. Prefer intent JSON for anything past a couple of legs - routine refinement is data edits.

## Hard rules

- Only your draft's recorded members (shown as Comments = PEA-TK-PLACE) are yours; Placement never touches an unrecorded element, whatever its Comments say. Never modify or delete anything else.
- use look({kind:"image",path}) on the exported plan ONCE after a commit to confirm before reporting success. Never read images during recon or between solve iterations - the report is the truth; images are the final visual check.
- On a Revit-busy error: wait, retry a few times, never stack concurrent runs.
