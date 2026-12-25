# Routing inside Ducts: spec for `e5/space-place` and `e5/space-ducts`

Slice `e2/space-spec`, 2026-12-24, read at `132d34a813`. Promoted here from `engineering-20261225` so it survives that run directory (owner ruling 2026-12-25: `e5/space-ducts` routing panel is owed for a later design session with the owner).

**Status as of 2026-12-25:**
- **Done (C# foundation):** `e5/space-place` (`trunk.path` exact-centreline contract in §3), `e5/space-solids` (closed solids + flat bend height in §1), `e5/space-extent` (per-obstacle open-shape extent, 588/691 CLEAR and 0 false-CLEAR on `project-f`), and `e5/intent-case` (case-insensitive `PlacementIntent` fields).
- **Owed:** `e5/space-ducts` (the Ducts routing panel, route decisions, steering controls, and live re-check UI described in §§4–5).
- **Owed (`E-SPACE-4` — unloaded links, 2026-12-25):** Space keeps refusing (`UNKNOWN`) whenever any Revit link is unloaded (`Replay.cs:165-168`). Do not add an "accept named unloaded links" path while the routing panel is paused; revisit alongside the panel design.

**Promote on landing:** sections 1 to 5 to `docs/features/ducts/LEDGER.md` under "Decided", when `e5/space-ducts` lands. Section 3 is recorded in `docs/features/mep-placement/LEDGER.md` under "Decided".

How each claim is supported:

- **[code]** read in this checkout.
- **[router]** produced by running the compiled `Pe.Space` router, with no Revit. Its source matches this checkout; the obstacle shapes were made up.
- **[live]** only a Revit run can prove it.
- **[wave 1]** depends on `ts/products/ducts/` code that `w4/s4-4` and `w4/s2-3` are changing. Check it again after they merge.

## 1. Read this first

The two slices can be built as described. On a real model, though, the router will rarely certify a route until two of its rules change. Neither rule belongs to these slices.

**A. One non-convex solid anywhere in the search box stops every route from being certified.** An I-beam, an elbow or hollow insulation is enough, even off the path. `ReadObstacles` marks the whole answer uncertain when a solid is not closed and convex (`dotnet/Pe.Space/Routing/RouteCoverage.cs:87-89`), and `Solve` then turns every CLEAR into UNKNOWN (`CorridorRouter.cs:128-129`).

| Obstacle [router] | Result |
|---|---|
| Box beam across the path | Detours are CLEAR |
| I-beam, same place | Every detour UNKNOWN, "Unverified solid" |
| I-beam 2.8 ft above the path, touching nothing | Straight run UNKNOWN, "Unverified solid" |

The brief's own prompt, "avoiding the steel beam", hits this. So does the anchor run, which starts at an elbow.

**B. Every bend reserves a cube of 2 × the larger duct side in all directions, including up and down** (`CorridorRouter.cs:26`, `RouteVerification.cs`, `Bodies`). A 22×10 bend needs 3.83 ft clear above and below its centreline; a 14×10 needs 2.5 ft. With a slab 2.18 ft above the 22×10 run, no bend was offered at all [router].

**Recommendation:** add a slice, `e5/space-solids`, before `J-space`, in `dotnet/Pe.Space/Routing/`, at about +30 to 45 lines.

- For A, accept any closed solid. The router already uses each solid's bounding box as the obstacle, and a box around a closed shape is conservative whether or not the shape is convex. `OpenFoldedMultiSolidMeshAndFullyEnclosingBodiesNeverClear` (`SpaceRouteTests.cs:297`) deliberately expects UNKNOWN for folded and multi-shell solids, so this changes a decision, not just code.
- For B, reserve the duct's own height at a flat bend. `The_reserved_bend_box_blocks_a_corner_obstacle_and_covers_the_real_elbow` (`PlacementClearanceProofTests.cs:32`) must still pass with real fittings.

I have not built or tested either change. **The planning thread must rule on this.** Without it, `J-space` can pass only in a model with box-shaped obstacles and an open ceiling, and must be reported that way.

## 2. The anchor run

`project-f`, one supply main. Coordinates are relative to port A so they do not locate the project.

| Real, from the capture | Value |
|---|---|
| Size | 22×10 in, rectangular, 1.5 in insulation |
| Port A | (0, 0), facing +X, at an elbow |
| Port B | (17.3203, 0), facing −X as seen by the new route, at a cap |
| Centreline | 10.8202 ft above its level |
| As built | One straight 17.32 ft duct |

In the scenario, that duct is removed and a new one is routed between the same two ports. The obstacle is **illustrative**: a 6 in square column at mid-run. Clearance is 2 in, and plain box ducts stand in for the elbow and the cap.

| Step [router] | Result |
|---|---|
| Ask | Two CLEAR options, 27.97 ft, 4 bends, stepping 5.5 ft north or south. The straight run is BLOCKED by the column |
| Move the north leg 2 ft further north | CLEAR, 31.97 ft, 4 bends |
| Same request at 14×10 | Options at 3.5 ft, 23.97 ft long. Moving the leg 2 ft north: CLEAR, 27.97 ft |
| Column moved onto a recorded 7.5 ft leg | BLOCKED, naming the column (run without the port gap from section 3) |

**"Steer it north by 2 ft" means moving the selected option's offset leg 2 ft further.** A 2 ft step off a straight run is impossible: the leg between two bends must be at least 3 × the larger side, so 5.5 ft at 22×10 and 3.5 ft at 14×10. Asking for it returned no certified route [router].

## 3. Scope and the `trunk.path` contract

### What version 1 does

One rectangular trunk at one elevation, between two ports, placed on the exact recorded centreline. No branches, risers, round duct or connections.

| Question | Answer | Rejected, and why |
|---|---|---|
| Where does the route start and end? | On each port's axis, **clearance + 0.01 ft** in front of the port face. At 2 in clearance that is a 2.1 in gap | Starting on the face using `RoutePort.Connection`. It works for a bare duct with exact coordinates [router], but insulation blocks it, a coordinate off by 0.00003 ft gives UNKNOWN, and convert and keep would both need the same exemption |
| Does Pe join the ends? | No. It reports each gap. The engineer joins them in Revit | Joining automatically. Placement connects no trunk end today, and the brief forbids silent connection |
| How is the search kept flat? | The search box is limited to ±(2 × larger side + clearance + 0.001 ft) in height. No vertical detour fits, and every result was planar [router] | Dropping sloped options afterwards. Up to 5 are returned in total, so vertical ones crowd out flat ones |
| What if the ports differ slightly? | Within 0.001 ft on an axis, B takes A's value. Beyond that in height, refuse | Passing raw values. A tiny offset makes the straight run non-orthogonal |

Without the gap rule, the port's own duct blocks every option [router]. `space.query` has no way to exclude it, by design (`NoWireRouteRequestCanNameSelfMembers`, `SpaceRouteTests.cs:460`).

### JSON shape

```json
"trunk": {
  "ductType": "Rectangular Duct: Mitered Elbows / Taps",
  "size": "22x10",
  "path": { "points": [[x, y, z], "..."], "from": 123, "to": 456 }
}
```

`points` are in host feet. `from` and `to` are optional element ids, used only to report the gaps.

In C#: `PlacementIntentTrunk` gains a last parameter, `PlacementIntentPath? Path = null`, with `PlacementIntentPath(double[][] Points, long? FromElementId, long? ToElementId)`.

Decode rules, each raising `PlacementIntentException`, which becomes `target-invalid`:

1. 2 to 256 points, each three finite numbers.
2. Every z equal to the first within 1e-6 ft. All are then set to the first.
3. With `path`, the fields `trunk.from`, `trunk.to`, `trunk.elevationFt`, `constraints.maxBends` and a non-empty `branches.terminals` are refused.

**Why the ends sit inside `path`:** an older add-in only warns about unknown fields (`PlacementIntent.cs:141-144`). Given `path` beside `from` and `to`, it would silently route its own way. With both missing it stops at "trunk.from missing" (`:115-117`).

### Placing it

- `ParseIntent` skips `ResolvePoint` for a path and derives the elevation from the path's z minus `Level.ProjectElevation`.
- `Engine.Solve` takes the port directions from the first and last legs, as `Clearance.Check` already does (`Clearance.cs:103-104`), and sends the points as `CheckPolyline` through `Clearance.Request` (`:42-45`). That returns one option and runs no search.
- Only CLEAR is drafted. BLOCKED becomes `collision`, UNKNOWN becomes `unresolved-check`. It never falls back to a search.
- The existing draft, convert and keep steps are unchanged. The path is stored in `Points3`, which `Materialize` already draws (`DraftWriter.cs:36-39`).
- The bend limit does not apply to a path. The engineer chose it.

**No frozen-core or codegen edit:** `IntentJson` is an opaque string on the wire (`PlacementBuildContracts.cs:60`), and the TypeScript host forwards it whole (`build-dispatch.ts`). Confirmed by reading, not by a codegen run.

## 4. In the Ducts page

### Opening it

A **Route** button sits next to the encoding picker in the picture (`furniture.actions`, `picture.tsx`). It swaps the content of the existing right-hand pane, `e-inbox`, from the rulings list to the route panel. A back button returns.

- No edit to `route-manifest.ts`. A new pane id or address field would need one, because panes are typed from the manifest (`duct-systems.tsx`, `region`). The panel's state is therefore local and is lost on reload; the recorded decision is not.
- Rejected: a popover, which closes when you click a duct in the picture.
- Product web code cannot import the app's host client, so `duct-systems.tsx` passes the calls in through `DuctsPaneProps`. [wave 1]

### Using it

1. **Pick two ports.** Select a duct or fitting, then choose **Use as A** or **Use as B**. `ducts.ports` supplies exact coordinates; the snapshot rounds to 4 decimals (`DuctSnapshots.cs:846`), so it supplies only the UniqueId. Open ports are listed first. A connected port cannot be chosen.
2. **Set the request.** Size comes from port A. Clearance defaults to 2 in. System and duct type are prefilled from port A's duct and stay editable. A note says: "Routes are checked as bare duct. Add insulation thickness to the clearance."
3. **Find routes.** `space.query` with `kind: "route"`, `maxOptions: 5`, `cellFt: 0.5`.
4. **Compare.** Each option shows its length, bend count, result, the clearance it was checked at, and the obstacle's name. The picture draws the options, with the chosen one solid. Clear options come first.
5. **Steer**, then **Check again**:

| Control | What it sends |
|---|---|
| Move this leg N/S/E/W by _ ft | A waypoint at the leg's midpoint, shifted. Replaces the previous one for that leg |
| Waypoints | An editable list of x, y. Up to 16, in order |
| Avoid an area | An x, y box over the full search height. Up to 512 |
| Search margin | Distance around the ports. Default 10 ft + 2 × the larger side, as `CorridorRouter.Around` |
| Size, clearance | New values |

6. **Record** `ducts/route`, with an optional reason.
7. **Draft in Revit.** `placement.build.apply` with `action: "solve"`. This creates placeholders and stays replaceable. Converting and keeping are separate buttons using the same command.

The router returns no measured gap (`RouteContracts.cs`, `RouteOption`). The panel must say "Clear at 2 in", never "2.4 in clear". Clicking a point in the picture is not possible in version 1, because `onPick` returns an element, not a position.

### Obstacle names

The router names a UniqueId and a placement. Look the element up with `revit.detail.elements` and show its category, type and id. For a linked element, say which link. If the lookup fails, show the UniqueId.

### Pea

The prompt: "Route a 14×10 supply trunk from port A to port B avoiding the steel beam, steer it north by 2 ft, record the choice and stage placement."

| # | Tool | Capability |
|---|---|---|
| 1 | `pe_find` | Find the operations |
| 2 | `pe_read` | `op:ducts.snapshot.walk` by element id, for the UniqueIds. Skip if the user mentioned the elements |
| 3 | `pe_read` | `op:ducts.ports` |
| 4 | `pe_read` | `op:space.query`, ask |
| 5 | `pe_read` | `op:space.query`, steered |
| 6 | `pe_read` | `decisions.read` for this key, to get `saw` |
| 7 | `pe_do` | `decisions.record` |
| 8 | `pe_do` | `op:placement.build.apply`, `solve` |

**Expected: 8 calls. Pass at 10 or fewer.** This is a count from the contracts, not a measured run [live]. If nothing is clear at step 4, Pea names the blocker, offers one change, and does not record or draft. That is 4 calls, plus a name lookup.

The route question is typed `Unknown` on the wire (`operation-types.ts:71`), so Pea cannot discover its shape. The `place-mep-ducts` skill must gain a short section with the request, the gap rule, the flat search box, and what "north by 2 ft" means.

## 5. The recorded decision

### Key

`decisionKey({ product: "ducts", cell: "route", subject, pair })`, each side `UniqueId:<id>#port:<n>`, built as `subjectOfEnd` does (`rulings.ts`) [wave 1]. No `ruling`, so there is one current route per pair of ports.

The key sorts its two sides (`decision-key.ts`, `decisionKey`), so **it loses direction**. The value holds the order.

Both ends must be ports. A route from a free point can be checked but not recorded, because it has no identity.

### Value

```ts
{
  ends: [{ port: DecisionSubject }, { port: DecisionSubject }], // A, then B
  path: [x, y, z][],       // host feet
  widthIn, heightIn, clearanceIn: number,
  system: string, ductType: string,
  waypoints: [x, y][],
  keepOuts: { name: string, min: [x, y], max: [x, y] }[],
  marginFt: number,
}
```

- Lengths in feet are rounded to 4 decimals. Two people's values are compared exactly, so unrounded noise would look like a disagreement. The 0.01 ft in the gap rule absorbs the rounding.
- `citations`: one `{ text, mediaType: "application/json", label: "Route check" }` holding the request, the chosen option, `observedAt` and the observation ids. Leave out the evidence block.
- Only a CLEAR option can be recorded.

### Basis

| Field | Value |
|---|---|
| `inputs` | One per port: reading `ducts.port`, with `x`, `y`, `z` (ft), `facing` (`"+X"`), `width`, `height` (in) |
| `covers` | Both port subjects |
| `calc` | `"ducts.route@1"`. Raise it when the gap rule, search box or router limits change |

Tolerance: 0.001 ft on coordinates, 0.01 in on sizes.

**What checks it:**

- `checkInputs` catches a moved, resized or turned port, **but only if it is given current port values, and nothing supplies them today**. The host's Ducts pricing read builds the `ducts.port` rows from the snapshot it already holds and passes them in directly. `checkInputs` accepts a map (`readings/index.ts:75-79`), so no published reading is needed. If `w4/s2-3` has added port values, reuse its name and fields. [wave 1]
- `checkInputs` never compares `calc`. **The same Ducts read does**, and adds its own change, as Rooms does (`house.ts:158-172`).
- A port missing from the open systems gives "can't check", not "changed".

### Obstacles

Obstacle positions are not stored. The panel asks `space.query` again with the recorded path as `checkPolyline`, on opening and on request.

| Situation | Shown |
|---|---|
| Certified | "Clear when checked at 14:02" |
| Blocked | "Now blocked by …" |
| Unknown | "Couldn't confirm this route is clear", with the reason |
| Revit closed | "Can't check obstacles while Revit is closed" |
| The route is already built | "Built here. Obstacles can't be checked against a built route" |

An earlier CLEAR is never shown as current. Any answer that is not `answered` counts as not checked.

**Already built:** once the ducts exist, the check reports the route blocked by its own ducts, because the query cannot exclude them. Detect it by finding that the blocker is a duct lying on the recorded path in the snapshot. Between convert and keep, Placement's keep step does re-check against the current model and refuses if something has moved in (`Keep_refuses_after_a_blocker_is_inserted_between_convert_and_keep`).

### Rulings list

`ScopedInbox` shows every `ducts` decision, and `valueOf` prints objects as raw JSON (`decisions.tsx`). Filter `route` out of that list and show it in the route panel. Pricing already ignores it (`decidedRuling` returns null). [wave 1]

## 6. Refusal wording

| Case | Text |
|---|---|
| Obstructed | "This route is blocked by {name}. Move the leg, avoid the area, or change the size or clearance." |
| No route | "No route fits between these ports at {size} with {clearance} in clearance. Bends need {3 × side} ft between them." |
| Not at one elevation | "This version routes at one elevation. Port A is at {a} ft and port B is at {b} ft." |
| Port faces up or down | "Port {A} faces {up/down}. This version routes level duct only." |
| Port at an angle | "Port {A} is not square to the model axes, so this route can't be checked." |
| Port already connected | "Port {A} is already connected to {name}." |
| Round or oval port | "This version routes rectangular duct only. Port {A} is {shape}." |
| Port moved since recording | "Port {A} moved {d} in since this route was recorded. Find the route again before placing it." |
| End left open | "Not connected: the duct stops {gap} in from {name}. Join it in Revit." |
| Equipment end left open | "Not connected: the duct stops {gap} in from the {name} connector. Pe does not connect equipment. Join it in Revit." |
| Revit closed | "Can't check obstacles while Revit is closed" |
| Check timed out | "The route check ran out of time. Reduce the search margin and try again." |
| Shape can't be checked | "Couldn't confirm this route is clear: the shape of {name} can't be checked." |
| Model incomplete | "Couldn't confirm this route is clear: {reason}." |

The two "Not connected" lines appear after every draft, even when all else succeeds. `Report.Check` currently prints "OK (stub range)" for gaps up to 0.5 ft (`Engine.cs:260-263`), so a path needs its own line. Timeout is `space.runner-timeout`, status 504 (`replay.ts:70-76`).

## 7. Proof

**`e5/space-place`**

- Portable tests: every decode rule, including that `from`, `to` or `elevationFt` beside `path` is refused; a slightly uneven z is flattened.
- Revit tests: an exact L-shaped path is drafted and converted; built centrelines match within 0.001 ft away from fittings; a blocked path refuses and keeps the earlier draft; a non-planar path refuses; both gaps are reported.

**`e5/space-ducts`**

- Tests for gaps, snapping, the flat search box, leg moves, key order against value order, rounding, `calc` changes, and "can't check".
- Real Chromium: pick, ask, steer, record, reload, with screenshots.

**`J-space`** [live]. The brief moves the obstacle after placing. That cannot work, because the built route blocks its own check. Use this order:

1. Ask, then steer with one waypoint.
2. Record, and see it on a second host.
3. Move the obstacle onto the route. The re-check names it.
4. Move it back. The re-check is clear.
5. Close Revit. The panel shows the "can't check" text.
6. Reopen, draft, convert.
7. Read the built centreline back and compare it with the record.
8. Move the obstacle in again. Keep refuses and names it.
9. Run the Pea prompt. Record the call count and time.

Report whether the model had real steel and fittings, or only boxes.

## 8. Files and estimates

**`e5/space-place`: about +110 lines (95 to 130). Fits +80 to 150.**

| File | Lines |
|---|---|
| `dotnet/Pe.Shared.RevitData/Placement/PlacementIntent.cs` | +45 |
| `dotnet/Pe.Revit.Placement/PlaceLib.cs` | +15 |
| `dotnet/Pe.Revit.Placement/Engine.cs` | +50 |
| Tests: `PlacementIntentTests.cs`, `PlacementBuildProofTests.cs` | not counted |

**`e5/space-ducts`: about +540 lines (480 to 600). Does not fit +350 to 500.**

| File | Lines |
|---|---|
| `ts/products/ducts/contract/src/duct-systems/route.ts` (new: value, key, `calc`, `ducts.port` fields) | +75 |
| `ts/products/ducts/contract/src/duct-systems/ducts-read.ts` | +8 |
| `ts/products/ducts/domain/src/duct-systems/route-request.ts` (new: gaps, search box, leg moves, intent, wording) | +120 |
| `ts/products/ducts/host/src/duct-systems/index.ts` | +35 |
| `ts/products/ducts/web/src/duct-systems/screen/route-panel.tsx` (new) | +190 |
| `ts/products/ducts/web/src/duct-systems/screen/picture.tsx` | +30 |
| `ts/products/ducts/web/src/duct-systems/screen/screen.tsx` | +10 |
| `ts/products/ducts/web/src/duct-systems/context.ts` | +10 |
| `ts/apps/web/src/routes/duct-systems.tsx` | +30 |
| `ts/products/ducts/contract/src/pea-guide.ts` | +32 |

To get under 500, cut drawing the options in the picture (−30) and the avoid-an-area form (−25; Pea could still send areas). I recommend allowing +550 instead: comparing routes without seeing them is a poor tool.

**Do not add a product command.** It would regenerate `command-axes.generated.ts` inside the frozen `host-contracts/src/agent/`. After the edits, run `pnpm --dir ts codegen`. If anything under that folder changes, stop and ask.

## 9. Seam contracts

### `e5/space-place`

1. **Source of Truth / In:** `trunk.path` in the opaque `IntentJson`: host-feet points at one elevation, plus optional end element ids.
2. **Identity Key & Out:** the existing draft generation. Out: placeholders on exactly those points, and the existing `PlacementBuildOutcome`.
3. **Precedence & Durability:** `path` excludes `from`, `to`, `elevationFt`, `maxBends` and terminals. It is checked, never re-solved. A refusal leaves the earlier draft intact.
4. **Failure honesty:** malformed or non-planar is `target-invalid`; blocked is `collision` with a name; unknown is `unresolved-check`. Each open end is reported as not connected, with its gap.
5. **Boundary & Deleted Owner:** only `Pe.Shared.RevitData/Placement` and `Pe.Revit.Placement`. No wire, codegen or `Pe.Space` edit. `CorridorRouter` stays the only clearance owner. Nothing is deleted.

### `e5/space-ducts`

1. **Source of Truth / In:** `ducts.ports` for exact ports, `space.query` for routes, the decision store for the choice.
2. **Identity Key & Out:** `ducts/route` on the sorted port pair, with ordered ends in the value. Out: the recorded decision, its review state, and a `trunk.path` intent.
3. **Precedence & Durability:** the recorded decision outlasts the panel, whose state is local. Two different open values show as contested, and the newest is used.
4. **Failure honesty:** port changes through `checkInputs`; `calc` compared by the Ducts read; obstacles only by a live re-check. Closed, timed out or unknown is never shown as clear.
5. **Boundary & Deleted Owner:** no edit to `route-manifest.ts`, the frozen core or `ts/apps/web/src/work/`. No new command or published reading. Runs after `e3/fans` and needs `e5/space-place` merged before drafting works. Nothing is deleted.

## 10. Where the brief was wrong

| Brief | Found |
|---|---|
| Steer north by 2 ft | Impossible as a step off a straight run. It works as a move of an existing offset leg |
| Options show "clearance/gap" | The router returns no measured gap |
| Ends can be duct ends | The port's own duct blocks the route. The route must stop just short |
| `checkInputs` covers port changes | Only when given current port values, which nothing supplies today |
| Place, then move the obstacle and re-check | The built route blocks its own check. Re-check before placing, or use keep |
| `Engine.cs:253-267` reports equipment ends | It also prints "OK" for gaps up to 6 in, so a path needs its own line |
| +350 to 500 lines | About +540 |

Confirmed: `path` needs no frozen-core or codegen edit (by reading), the pair key loses direction, and the panel opens with no manifest edit if it reuses a pane.

## 11. Not proven

- Nothing was compiled into the product, and no Revit, page or Pea run was made.
- Whether real captures of steel, elbows and insulation arrive as non-convex solids. The code says they fail if they do; the router runs used shapes I made up.
- Whether Revit placeholders count as obstacles, which affects a re-check while a draft is staged.
- Whether adding a field to the Ducts read leaves the frozen generated file unchanged.
- How long a live `space.query` takes on a large model.
- How the Ducts page behaves with Revit closed and no saved reading. The route panel may have no ports to show.
- Pea's real call count and time.
