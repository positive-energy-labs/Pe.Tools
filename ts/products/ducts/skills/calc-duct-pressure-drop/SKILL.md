---
name: calc-duct-pressure-drop
description: Use for any ductwork airflow question - what a unit (ERV, MUAS, fan coil, AHU) connects or ties into, what it feeds or draws from, which way air flows - and for duct pressure drop, static pressure or required ESP. Reads the fan calc and explains its path ends, blockers and sourced inputs.
finds: pressure drop, pdrop, static pressure, esp, external static, friction, duct losses, fan static, can the fan handle it, critical path, size my ducts, duct sizing, trunk size, what size duct, bigger return, air on the second floor, airflow problem, inches of water
---

# Calculate Duct Pressure Drop

Read one fan's pressure-drop calc. Each number is a sum along a path; an incomplete known subtotal is never required ESP.

## Standalone straight-duct calculations (off-model)
Never do hand arithmetic or re-implement Darcy-Weisbach formulas. Call `find({ card: "ducts" })` to inspect `@pe/ducts`, then run `@pe/ducts` (`solve`, `friction`, `rectSection`, `roundSection`, `darcyLoss`, `GALVANIZED_STEEL_ROUGHNESS`) via `run({ language: "ts", source })` or `run({ member: "ts:@pe/ducts#<fn>", input })` (multi-argument members take an argument array or named object). Report the computed numbers directly.

## Find the fan, show its worksheet and explain the calculation
All registered reads run in a TypeScript `source` run (`run({ language: "ts", source })`):

    import { host } from "@pe/sdk";
    export default () => host("reads.value", { body: { read, args } });

Read the result from `value`; `seq` and `deps` say which later change moves it.

1. Read `fans.roster` with `args: { target: <documentKey>, mark }` (omit `mark` for the whole roster). It returns ports matching `mark` (case-insensitive) with `unitId`, `uniqueId`, and `portIndex`. Marks are not unique, and a family/type name (Fantech MUAS 10, Greenheck ESD-403) identifies a product, not the unit's mark. Suggestions stay unconfirmed until ruled.
2. For a pressure-drop or ESP question about one identified fan, open its worksheet once unless the user wants an answer only. Build `code = "UniqueId:<uniqueId>#port:<portIndex>"` from that roster row and run in `mode: "commit"`:

    import { host } from "@pe/sdk";
    export default async () => {
      const { hostStart, ticket } = await host("places.get", {});
      return host("pages.launch", {
        body: {
          key: "route:fans.open",
          target: { kind: "document", key: target },
          input: { fan: { kind: "ids", ids: [code], active: code } },
          opening: { hostStart, ticket, requestId: crypto.randomUUID() },
        },
      });
    };

   Continue the calculation even if the view is unavailable.
3. Read `fans.calc-detail` with `args: { target, mode: "fan", unitId, portIndex }`. For a named start and end, use `{ target, mode: "chain", start: { elementId, connector? }, end: { elementId }, direction: "supply" | "return" }` (a chain makes no fan ESP claim). Repeat with `basis` and `detail` (`{ kind: "legs", pathId }`, `{ kind: "elements" }`, `{ kind: "inputs" }`, or `{ kind: "worksheet" }`) using the returned `next` handles; on a stale basis, read a new overview. Use `fans.calc` (`{ target, fan: [code] }`) for the fan editor projection and `fans.calc-breakdown` (`{ target, mode: "fan", unitId, portIndex }`) for runs and sections.
4. Report every blocker with its element and connector, effect on the total, and closer. Report known subtotal, completeness, and required ESP exactly as returned. Never call an incomplete path critical.
5. Calc and roster reads write nothing. Stage a value on the cell that owns it, then read the calc again. Each edit is `{"target": {"at": "cell", "product", "cell", "subject"}, "value"}`; `{"target", "clear": true}` clears it. Criteria cells take no subject.

| To set | product | cell | subject | value |
| --- | --- | --- | --- | --- |
| Terminal airflow, cfm | fans | flows | the terminal's subject | 150 |
| Terminal drop | fans | terminalDrops | the terminal's subject | {"inWg": 0.05} |
| Part or fitting drop | fans | componentDrops | the part's subject | {"inWg": 0.1} |
| Unit airflow, cfm | fans | equipmentFlows | the unit's subject | 1200 |
| Unit rated ESP | fans | ratedEsp | the unit's subject | {"inWg": 0.5} |
| Fan or passive unit | fans | roles | the unit's subject | {"role": "fan"} |
| Join two ends, or refuse to | duct-systems | assumptions | join:<uniqueId>:<connector>\|<uniqueId>:<connector>, lower uniqueId first | {"kind": "verdict", "verdict": "connect"} or "ignore" |
| Cap an open end | duct-systems | assumptions | open-end:<uniqueId>:<connector> | {"kind": "verdict", "verdict": "capped"} |
| Drop of one proposed path | duct-systems | assumptions | component-drop:<fitting key> | {"kind": "component-drop", "inWg": 0.1} |
| What a unit family is | duct-systems | kinds | ["<family>","<type>"] | {"kind": "fan-coil"} |
| Table a loss rule reads | duct-systems | rules | the rule key | {"table": "<table id>"} |
| Rule for a family no rule matches | duct-systems | ruleAssignments | the family name | {"rule": "<rule key>"} |
| Project criterion | duct-systems | velocitySupplyFpm, velocityReturnFpm, terminalDropInWg, autoJoinGapIn, healBoxIn, splitPolicy, allowanceSupplyInWg, allowanceReturnInWg | none | a number; splitPolicy is "even" or "proportional" |
6. Every blocker, path end, leg and inputs row carries `label`, `elementId` and `subject`. Cite elements as `<label> · #<elementId>` (e.g. `40 · #1403787`) and edit them by `subject`.
7. Accept or reject a heal proposal via the `join:` ruling above, never a Revit heal. A capped open end is neither an end nor a blocker. `component-drop:` applies only to a proposed tee, tap or transition. Assumed ESP uses the continued walk; flow and pricing gaps still withhold it. The `inputs` detail returns every resolved value with its source (`run`, `Work`, `model`, `firm`, `default`, `none`), units, version, missing/invalid status, and fitting key/rule/table/candidates. A `sibling-fan` end is another fan sharing the trunk, priced to the junction and carrying none of this fan's flow.
8. Stage a terminal airflow with cells.edit (mode "commit") as in skill:general/edit-shared-work, using the handle from host("work.get", { params: { route: "fans" }, query: { target } }) and input {"edits": [{"target": {"at": "cell", "product": "fans", "cell": "flows", "subject": "UniqueId:<uniqueId>"}, "value": <cfm>}]}. When the person gives an element number, use host("operation.call", { body: { key: "revit.resolve.references", request } }) with documentKey on run and input {"referenceText": "<element number>", "handleKinds": ["Element"], "compact": true}; the uniqueId is candidates[0].handle.uniqueId.
9. Read `inputs` detail for full closer notes and candidates. Propose a sourced default or a basis-bound previewed heal with its effect on the total. After an authorized change, read a new sheet and report its measured effect; unknown effects stay unknown until recomputed.

## Interpreting and writing the worksheet
Answer connectivity and airflow-direction questions from this calc's path ends and legs, never from per-connector `Direction` or flow flags (those read air backwards). Name each unit by mark or type, and say when a path ends at an open end.

`/fans` is the one authority for required static pressure. Required ESP is a computed result, never staged. Joins are ruled in `duct-systems` Work, not `fans`. To plan and write fan losses to Revit (`sheet.plan`, then `sheet.apply` with `previewRef` via `actions.admit` as in `skill:general/edit-shared-work`), first stage `{ target: { at: "cell", product: "fans", cell: "writeIntent" }, value: { walk: { unitId, portIndex } } }` with `cells.edit`, then pass `{ work: work.handle }` — never native arrays or coefficients. Preview first; apply re-derives and refuses a changed seal without clearing edits. Firm configuration can select a parameter name or write nowhere (`requiredEsp: ""`).

For a teaching illustration with assumed inputs (no Revit model needed), publish a scratch Page in a TypeScript `mode: "commit"` run:

    import { place } from "@pe/sdk";
    export default () => place.publishPage({ slug: "duct-pressure-lesson", title: "Duct pressure budget", html: '<!doctype html><html><head><title>Duct pressure budget</title><style>body{font:18px system-ui;padding:24px}section{display:flex;gap:12px}article{padding:16px;background:#eee;flex:1}output{font-weight:bold}</style></head><body><h1>Where the pressure goes</h1><p>Illustrative inputs, not a model reading.</p><section><article>120 ft duct<br>0.12 in. wg</article><article>Two elbows<br>0.06 in. wg</article><article>VAV allowance<br>0.25 in. wg</article></section><p>Losses in series add: <output>0.43 in. wg</output>.</p></body></html>' });

## Evidence for a calc-relevant number
Frame equipment questions around what each component on the walked path does to the air. For every calc-feeding value (flow, pressure, capacity, rating, connection size), cite the project cut sheet/submittal first, then schedule, then vendor data. Render schedules and charts with `look({ kind: "pdf", path, page })` (text layers drop strike-throughs and revision clouds). When sources disagree or document verification is asked:
0. Locate the project folder by distinctive title words across drive letters and synced shared drives (`G:/Shared drives/*/`), two or three levels deep — never deep-find home/OneDrive or treat ACC mirrors or Pe.Tools checkouts as design records.
1. Inventory the project folder once (path, extension, size, modified date) and sort into design-basis calcs (`.xlsx`), issued sets (ASI, addendum, bulletin, RFI, CD, permit), submittals/cut sheets, schedules, and markups.
2. Rank sources: newest issued set wins over older sets and markups (date from filename, then title block, then mtime). Search all pages of the winning set before calling a tag unscheduled, and render schedule pages with `look({ kind: "pdf", path, page })`.
3. Open design-basis spreadsheets (`openpyxl` with `data_only=True`) and cite file, tab, cell, and basis.
4. Read page 1 of every cut sheet/submittal for each component kind (substitutions often keep the basis-of-design filename). If missing a curve or rating, fetch the manufacturer's published PDF via web search into the product home and read the curve with `look`.
5. Check each candidate value against component limits (min airflow, max velocity, available static pressure).
6. Report one row per walked component (model, source, pressure drop/available pressure at design flow, limit). Leave a cell blank only after a web search for that exact model came back empty, naming the query. Fill blank sheet inputs from the model or documents through `fans` or `duct-systems` Work with source cited, then re-read the calc.

- Never grep raw snapshots or analysis artifacts for pressure drop.
- Never elect groups, assign a system fan, or use circuit calculations or network totals as the pressure-drop path.
- Never write required ESP from an incomplete calc or confuse rated ESP with required ESP.
