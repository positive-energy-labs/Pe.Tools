---
name: calc-duct-pressure-drop
description: Use for any ductwork airflow question - what a unit (ERV, MUAS, fan coil, AHU) connects or ties into, what it feeds or draws from, which way air flows - and for duct pressure drop, static pressure or required ESP. Reads the fan calc and explains its path ends, blockers and sourced inputs.
finds: pressure drop, pdrop, static pressure, esp, external static, friction, duct losses, fan static, can the fan handle it, critical path, size my ducts, duct sizing, trunk size, what size duct, bigger return, air on the second floor, airflow problem, inches of water
---

# Calculate Duct Pressure Drop

Read one fan's pressure-drop calc. Each number is a sum along a path; an incomplete known subtotal is never required ESP.

## Standalone straight-duct calculations (off-model)
When the user asks for duct velocity, hydraulic/equivalent diameter, friction rate, or straight-duct pressure drop without a Revit model (or for a quick sizing check), never do hand arithmetic or re-implement Darcy-Weisbach formulas. Call `find({ card: "ducts" })` to inspect the `@pe/ducts` symbol card, then execute `@pe/ducts` (`solve`, `friction`, `rectSection`, `roundSection`, `darcyLoss`, `GALVANIZED_STEEL_ROUGHNESS`) via `run({ language: "ts", source })` and report the computed numbers directly.

## Find the fan, show its worksheet and explain the calculation
1. Read route:reads.value (read fans.roster) with {target: <document key>, mark}: it returns only the ports whose mark matches, case-insensitive. Use the row's unitId and portIndex; marks are not unique, so several rows can return, and no row means no fan port carries that mark. Omit mark only when the whole roster is wanted. A family or type name (Fantech MUAS 10, Greenheck ESD-403) identifies a product, not the unit the person named; match the mark. Suggestions remain unconfirmed until the engineer rules.
2. For a pressure-drop or ESP question about one identified fan, show its worksheet beside the conversation unless the user wants an answer only. Use pages.launch in a TypeScript run with key "route:fans.open", documentKey equal to the roster target and input {fan: {kind: "ids", ids: [code], active: code}}. Build code as "UniqueId:<uniqueId>#port:<portIndex>" from that roster row. Open once, then continue the calculation even if the view is unavailable.
3. Read route:reads.value (read fans.calc-detail) with {target, mode: 'fan', unitId, portIndex}. For a named start and end, use mode 'chain', start {elementId, connector?}, end {elementId}, and asserted direction 'supply' or 'return'. A chain makes no fan ESP claim.
4. Read the sheet's blockers back to the person with their element and connector, effect on the total, and closer. Report known subtotal, completeness, and required ESP exactly as returned. Never call an incomplete path critical.
5. The calc read takes no edits and writes nothing. Stage a value on the cell that owns it, then read the calc again.
6. Each edit is {"target": {"at": "cell", "product", "cell", "subject"}, "value"}; {"target", "clear": true} takes it back. Criteria cells take no subject.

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
7. Every blocker, path end, leg and inputs row carries label, elementId and subject. Cite an element to the person as its label and #elementId, for example 40 · #1403787, and edit it with its subject.
8. A heal proposal is accepted or rejected as the join ruling above, never a Revit heal. An open end ruled capped is neither an end nor a blocker. The path drop row is only for a path through a proposed tee, tap or transition. Assumed ESP uses the continued walk; flow and pricing gaps still withhold it. The inputs detail returns every resolved value with its source (run, Work, model, firm, default, none), units, version and missing/invalid status, and its fittings census names each fitting's key, rule, table and candidates. A 'sibling-fan' end is another fan sharing the trunk, priced to the junction and carrying none of this fan's flow.
9. Stage a terminal airflow with cells.edit as in skill:general/edit-shared-work, using the handle from work.get and input {"edits": [{"target": {"at": "cell", "product": "fans", "cell": "flows", "subject": "UniqueId:<uniqueId>"}, "value": <cfm>}]}. When the person gives an element number, use operation.call for revit.resolve.references with documentKey and input {"referenceText": "<element number>", "handleKinds": ["Element"], "compact": true}; the uniqueId is candidates[0].handle.uniqueId.
10. Use the returned next handles with the same target, mode, and basis to read a path's legs, walked elements, or inputs and provenance. A stale response means read a new overview; never reuse a handle against a different basis.
11. Read fans.calc with {target, fan: ["UniqueId:<uniqueId>#port:<portIndex>"]} for the fan editor projection and fans.calc-breakdown for runs and sections. Required ESP is a result, never staged.
12. Read inputs detail for the full closer notes and candidates. Propose a sourced default or a basis-bound previewed heal for a blocker, with its effect on the total. Use only an available typed preview/write contract and the returned candidate. If that door is unavailable, report it as owed; do not substitute old group heals. After an authorized change, read a new sheet and report its measured effect. Unknown effects stay unknown until recomputed.

## Interpreting the worksheet
Connectivity and airflow questions (what a unit ties into, where its air goes, whether two units are connected) are answered by this calc's path ends and legs, which resolve airflow direction from the network. Never answer them from a script over connector Direction or flow-direction flags: those are per-connector labels, not the air's path, and reading them reads the air backwards. Name each unit by its mark or type, and say when a path ends at an open end instead of a unit.
Registered reads use route:reads.value with { read, args }: put target and calc selectors in args and read the result from value; seq and deps say which later change would move it.
Calc and roster reads never edit Work. /fans is the one authority for required static pressure. Required ESP is a computed result, never staged. Stage rated ESP and other fan inputs through route:fans at expectedRevision; the write uses the complete claim. Firm configuration can select a parameter name or writes nowhere (requiredEsp: ""); absent or null inherits the default. Joins cannot be accepted on /fans: follow Fix in /duct-systems and edit that tool's Work. Preview first; apply re-derives and refuses a changed seal without clearing edits.
Before planning fan losses, stage route:fans writeIntent.walk { unitId, portIndex } from fans.roster. Send only target and work: { key, revision }, never native arrays or coefficients. Write targets derive from that walk and current fan Work, never from the open Page. System heal scope and fan assignment remain in /duct-systems Work, not fan calculations.
Frame an equipment question as what each component on the walked path does to the air, not which number is right. For each component whose number feeds a calc (flow, pressure, capacity, rating, and a value that cannot be wrong, such as a connection size), get that component's own data: the project cut sheet or submittal first, then a schedule, then the vendor's site. Cite the page.
Read schedules and charts with look({kind:"pdf",path,page}). The text layer drops strike-throughs and revision clouds.

Worked example, the Snowdon duct-loss shape (page:@snowdon-ducts/pages/tour): explain the pressure budget as straight duct plus fittings plus a VAV allowance. For a teaching illustration, publish it directly with assumed inputs using no Revit document:

    place.publishPage({ slug: "duct-pressure-lesson", title: "Duct pressure budget", html: '<!doctype html><html><head><title>Duct pressure budget</title><style>body{font:18px system-ui;padding:24px}section{display:flex;gap:12px}article{padding:16px;background:#eee;flex:1}output{font-weight:bold}</style></head><body><h1>Where the pressure goes</h1><p>Illustrative inputs, not a model reading.</p><section><article>120 ft duct<br>0.12 in. wg</article><article>Two elbows<br>0.06 in. wg</article><article>VAV allowance<br>0.25 in. wg</article></section><p>Losses in series add: <output>0.43 in. wg</output>.</p></body></html>'})

The result supplies the published Page URL. Replace the assumed values only after an actual model reading. A prose-only explanation or a link to an example without its required document is not delivery.

## Evidence for a calc-relevant number

When two sources disagree on a number that feeds a calc, or the user asks whether the documents were checked, do these in order before you answer:
0. Locate the project folder before anything else. Take the project's distinctive words from the document title. List every drive letter, including mapped network drives and synced shared drives (for example G:/Shared drives/*/), and match folder names only, two or three levels deep on each; never run a deep recursive find over a home or OneDrive folder. A firm keeps one project folder with calcs, submissions and cut sheets in it; a model-sync mirror (ACC, Desktop Connector) holds models, not the design record. A Pe.Tools source checkout and its .artifacts are developer evidence, never project documents.
1. Inventory the project folder once. List every file recursively with its path, extension, size and modified date (one shell command; do not open files yet). Sort them into kinds: design-basis calcs (spreadsheets such as .xlsx with load, ventilation, makeup air or sizing in the name or path), issued documents (ASI, addendum, bulletin, RFI response, revision, CD or permit set), submittals and cut sheets, schedules, and markups or redlines.
2. Rank the sources. The newest issued document for that system wins over older issued sets, and every issued document wins over markups, redlines and drafts. Take the date from the file name first, then the title block, then the modified date. On the winning sheet, a revision cloud or delta marks a change, and a struck-through row or value is deleted: say so instead of quoting it. Name the document you ranked first and why. Before you say a tag is not scheduled, search the text of every page of the winning set for it. Before you quote any schedule row, render that page with look({kind:"pdf",path,page}): the text layer reports a struck row as live.
3. Find the design basis. A scheduled or modeled number came from a calc. Open every design-basis spreadsheet that could hold it (read all tabs with Python, openpyxl with data_only=True, and print the labelled rows), and find the row that produces the number. Cite file, tab and cell, and state the basis in words.
4. Get each component's performance data. For the fan, heater, coil, filter, damper and louver on the walked path, use the project cut sheet or submittal. A file name does not tell you its maker or model: a substitution's submittal often keeps the original basis-of-design name, so open page 1 of every cut sheet and submittal for that component kind before you call one missing or out of date. When that lacks a curve or a rating, fetch the manufacturer's published data yourself: WebSearch for the exact model with submittal, performance or catalog, download the PDF with curl into the product home, and read the curve with look({kind:"pdf",path,page}). Read off the value at the design flow. Never ask the user or a rep for data a public page holds.
5. Check each candidate number against each component's limits (minimum airflow, maximum velocity, available static pressure), and say which candidate the components can actually support.
6. Report one row per component on the walked path (fan, heater or coil, filter, silencer, damper, louver or hood, the duct itself, and each unit the path ends at): its model, the source of its data, its pressure drop or available pressure at the design flow, and its limit. A schedule source is a page you rendered and cropped to that row; a vendor source is a URL you fetched. A cell may stay blank only after you ran a WebSearch for that exact model's data and it came back empty: name the query. A blank with no search behind it means step 4 is not done.
When a sheet input is blank and the model or a document has the value, fill it yourself through the owning Fans or Duct Systems tool's Work with the source cited, then read the calc again. Do not only offer to.

- Never grep raw snapshots or analysis artifacts for pressure drop.
- Never elect groups, assign a system fan, or use circuit calculations, or network totals as the pressure-drop path.
- Never compute pressure drop by hand or rebuild the engine in scripts; for standalone duct math, call `find({ card: "ducts" })` and execute `@pe/ducts` (`solve`, `friction`, `rectSection`, `roundSection`, `darcyLoss`, `GALVANIZED_STEEL_ROUGHNESS`) via `run({ language: "ts", source })`.
- Never write required ESP from an incomplete calc or confuse a fan's rated ESP with its required ESP.
