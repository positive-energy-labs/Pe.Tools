---
name: build-revit-family
description: Build, extend, or fix a Revit family from a family spec file (.json) or from a manufacturer cut sheet or submittal. Use when the user asks to build a family from a spec, add a type and rebuild, build out, add sizes, connectors, clearances, or accessories to a family, or make a family match a spec sheet.
finds: build a family, new family, family from a cut sheet, submittal, manufacturer, add a type, add sizes, connectors, clearances, fix a family
---

# Build Revit Family

A family is a spatial claim. Counts and flexed formulas prove that numbers hold, never that a solid sits on the side the drawing shows. The user should never have to be your eyes.

## From a spec file

A family spec is one JSON file whose $schema ends /schemas/settings/FamilyFoundry/models.json. Build it, and rebuild after every edit, with one call:

use host("actions.admit", { body: { id: crypto.randomUUID(), key: "family.build", input: { specPath: "<absolute path of the spec .json>", modelDirectory: "<folder holding its nested families; omit when they sit beside the spec>" } } }) in a TypeScript commit run (timeoutSeconds 900) and wait with host("actions.read", { query: { id, wait: "30000" } })

It needs a connected Revit session and no open document, and it changes none: the .rfa lands in a fresh run folder. The result is converged, residueCount, outputPath and receiptPath; report outputPath, and copy the .rfa where the user wants it. A build converges or the call fails with the residue in its message (section, key, expected, observed). Fix the spec and build again. Never script the engine around this door, and never edit a built .rfa by hand: the spec is the source.

A nested family the spec names (nested.<slug>.family) must sit in modelDirectory as <family>.json or <family>.rfa.

Editing a spec. Read the README beside it first when there is one. Edit the file with your file tools, then build.

- Sections: family (name, category, template, placement), parameters, types, datums (the template's own planes), refPlanes, refLines, dimensions, forms, nested, connectors.
- A new type is one more row under types: copy a row, rename its key, change the cells that differ. Type order is free.
- A length is text with its unit ("14in", "2.5ft"). "param:<name>" binds a slot to a parameter. A parameter holds a value or a formula, and isInstance says which kind it is.
- A connector names the plane its face lies on (on) and two planes that cross at its centre (at). An at entry may be "midway:A|B", the plane halfway between planes A and B.
- State flowDirection, flowConfiguration and lossMethod on every Duct and Pipe connector. A slot left out reads back as Revit's default and the build fails on that one difference.
- Every Duct and Pipe connector the engine creates gets a stub solid on its own. stub only overrides the depth, a literal or param: (default 2 in). An Electrical connector has no stub.
- A connector may ride a reference line's end: "on": "line:line-1.end", with no at and no stub, because the line is its stub. A reference line pinned at both ends (from and to, two planes each) points wherever its four planes put it, which is how one connector moves between faces by formula.
- Patching a captured family: a connector it already holds, left exactly as written, is left alone (no stub, no refusal). Any authored change to it makes the engine recreate it with a stub. To keep an old stubless connector, do not restate it.
- The schema: use host("operation.call", { body: { key: "settings.schema", request: { schemaUrl: "/schemas/settings/FamilyFoundry/models.json" } } }) in a TypeScript run with documentKey set to an open Revit document; it refuses without one. It is about 190 KB, so search it for the section you need.

The smallest spec that builds, two types and one pipe connector:

{ "$schema": "/schemas/settings/FamilyFoundry/models.json",
  "family": { "name": "Example Box", "category": "MechanicalEquipment", "template": "Mechanical Equipment", "placement": "OneLevelBased" },
  "parameters": { "Width": { "dataType": "Length", "value": "24in" }, "Pipe Size": { "dataType": "Length", "value": "1in" } },
  "types": { "Standard": {}, "Wide": { "Width": "36in" } },
  "datums": { "Ref. Level": { "normal": "Z", "isLevel": true }, "Center (Left/Right)": { "normal": "X" }, "Center (Front/Back)": { "normal": "Y" } },
  "forms": { "body": { "kind": "Prism", "center": ["Center (Left/Right)", "Center (Front/Back)"], "bottom": "Ref. Level", "width": "param:Width", "depth": "12in", "height": "18in" } },
  "connectors": { "pipe-supply": { "domain": "Pipe", "systemType": "HydronicSupply", "on": "body.top", "at": ["Center (Left/Right)", "Center (Front/Back)"], "shape": "Round", "diameter": "param:Pipe Size", "flowDirection": "In", "flowConfiguration": "Preset", "lossMethod": "SpecificLoss" } } }

A built family still owes the checks under Method step 5 before you call it done.

## Method

1. Read the cut sheet or submittal and cite the page, table, or detail behind each modeled value. Tables give sizes, and drawings give sides, offsets, and which openings exist.
2. Inventory before building, then align on it: every size column is a type; every opening drawn is a connector (supply, return, outside air, each pipe, drain, power); every option is a Yes/No toggle; every clearance zone is a block. A ruling about one axis never removes items on another: "no three-phase" removes electrical variants, not cabinet sizes. Ask.
3. Parameters: search the parameters service cache for the firm's shared parameters first. Create a family parameter only when none of them fits, and name it in your report. Sheet dimensions are type parameters.
4. Clearances: nest the company clearance family (!Mechanical Equipment_Clearance_Rectangular_UH in the PE library, or the one the user names) once per zone, always on. Ask before modeling clearance as plain solids.
5. Verify after every geometry write: family.look with the family's Yes/No toggles, then read the plan and the connection-side elevation beside the matching page. Check in its census that every inventory connector exists in every type and toggle state. Before calling it done, run family.loadTest and read its warnings, duplicate names, and images. Do not report the family done until both family.look and family.loadTest pass and you have read their outputs.

## Gut check first

Parameters are the obvious review. What a project feels when the family loads is the connectors, the toggles, the orientation and the nested families, and that view decides what the parameters beneath must be. Write it before you align and again before you report done, per type and per toggle state:

- Every connector: domain, system classification, flow direction, shape and size, and the family parameter that drives each of its size, flow, pressure drop, voltage and load. A connector whose size or flow nothing drives is a finding, not a detail.
- Every toggle and variant: which solids and connectors each state shows, and which connectors stay in the project unconnected while the option is off.
- Orientation: the hand, which side the connections and the control box sit on, where the origin is, and what the flip controls do.
- Nested families by name, shared or not, and what each one schedules as.

Census this with a script when the look census does not carry it; never report it from memory.

## Sheet letters

- A cut sheet's lettered dimensions are labels local to one drawing and its table, never identities. The same letter often means different things on different pages: on the Magic Aire HCB submittal, L is the supply opening height for sizes 04 to 20 and an offset for 30/40, where J is the height.
- For each table, map every letter to its meaning by finding where its drawing dimensions it. Name parameters by meaning (Supply Opening Height), never by letter. Show the per-table map when you align; a letter whose meaning changes between tables is a finding.
- Check each mapping against the cabinet: an opening must fit inside its face, and its offsets plus its size must not exceed the face.

## Accessories

Mixing boxes, filter racks, curbs and their top, back and bottom variants have no free shape. Present the three shapes with their costs and let the user choose, per family or as a company standard:

- Nested family behind a Yes/No toggle keeps the accessory schedulable with its model-number types. Its connectors are not the host's, so each needs a host stub and a host connector. No connector can hide, so every variant's connectors stay in the project unconnected while that option is off; three outside-air variants mean three dangling connectors. Users must remember the toggles.
- Host geometry is the simplest and carries fully through family capture. The accessory is no longer a schedulable element of its own, and its connectors still dangle when the option is off.
- A model group of separate families, placed together and ungrouped after placement, keeps each part's own connectors and schedule rows, and nothing dangles. The parts are not driven by the host's size parameters, and edits happen after placement.

## Revit laws

- A connector inside a nested family is not the host's connector, and no connector can be hidden. An accessory opening (a mixing box outside-air collar) needs a host-owned stub extrusion that copies the collar footprint, with the connector on the stub's face; the stub follows the toggle, the connector stays.
- A connector hosted on a nested instance face does not follow the instance. Host it on a host extrusion locked to formula-driven planes.
- Nested families with one name merge into one loaded family in a project. Give every nested family a unique name.
- A rectangular connector's width axis comes from the host face, not the edge argument. Rotate it about its normal, then census the width direction.
- A nested family's type slot cannot be associated. Make its size parameters instance and associate those.
- A value set before a dimension is labeled does not drive it. Set it again after labeling.

Report the inventory with each item built or not, the PE and family parameters used, and the look and loadTest verdicts with the image paths you read.
