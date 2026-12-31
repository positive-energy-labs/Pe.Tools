---
name: build-revit-family
description: Build, extend, or fix a Revit family from a family spec file (.json) or from a manufacturer cut sheet or submittal. Use when the user asks to build a family from a spec, add a type and rebuild, build out, add sizes, connectors, clearances, or accessories to a family, or make a family match a spec sheet.
finds: build a family, new family, family from a cut sheet, submittal, manufacturer, add a type, add sizes, connectors, clearances, fix a family
---

# Build Revit Family

A family is a spatial claim. Flexed formulas prove numbers hold, never that solids and connectors match the drawing. The person should never be your eyes.

## Doors and runnable calls

Read `find({ card: "family.build" })`, `find({ card: "family.look" })`, or `find({ card: "family.loadTest" })` for full DTOs. Author via a Family Foundry spec (`family.build`) or a C# script (`skill:general/write-revit-csharp-script`); both owe the same checks, blank-data rules, and delivery.

Build a spec JSON (`$schema` ending `/schemas/settings/FamilyFoundry/models.json`) in a TypeScript **commit** run (`timeoutMs: 600000`, `session` from `find()`, no open document needed):

```ts
import { host } from "@pe/sdk";
export default async () => {
  const id = crypto.randomUUID();
  await host("actions.admit", { body: { id, key: "family.build", target: { kind: "session", session: "<sessionId>" }, input: { specPath: "<abs spec .json>" } } });
  let receipt;
  do { [receipt] = await host("actions.read", { query: { id, wait: "30000" } }); } while (receipt && (receipt.state === "running" || receipt.state === "admitted"));
  return receipt;
};
```

It returns `outputPath` and `receiptPath` or fails with residue (`section`, `key`, `expected`, `observed`); fix the spec and rebuild. Pass optional `modelDirectory` in `input` when nested families (`nested.<slug>.family`, as `<family>.json` or `<family>.rfa`) do not sit beside the spec.

Inspect an **open family document** (`documentKey` from `find()` after opening the `.rfa`) in a TypeScript **read** run (pass Yes/No parameter names in `toggles` when the family has options):

```ts
import { host } from "@pe/sdk";
export default () => host("operation.call", { body: { key: "family.look", request: { outDir: "<abs dir>", toggles: [] } } });
```

```ts
import { host } from "@pe/sdk";
export default () => host("operation.call", { body: { key: "family.loadTest", request: { outDir: "<abs dir>", units: "<units>" } } });
```

Fetch the spec schema in a TypeScript **read** run with any open Revit `documentKey`:

```ts
import { host } from "@pe/sdk";
export default () => host("operation.call", { body: { key: "settings.schema", request: { schemaUrl: "/schemas/settings/FamilyFoundry/models.json" } } });
```

## Spec basics

- Sections: `family` (`name`, `category`, `template`, `placement`), `parameters`, `types`, `datums`, `refPlanes`, `refLines`, `dimensions`, `forms`, `nested`, `connectors`. Read any sibling README first.
- Lengths carry units (`"14in"`, `"350mm"`); `"param:<name>"` binds a slot; `isInstance` picks instance vs type.
- Connectors take face plane `on` and crossing planes `at` (supports `"midway:A|B"`), or `"on": "line:<id>.end"` (no `at`/`stub`). State `flowDirection`, `flowConfiguration`, and `lossMethod` on Duct/Pipe connectors (omitting causes residue). Duct/Pipe connectors get a 2 in stub (`stub` overrides depth); Electrical gets none. Leave untouched captured connectors verbatim.

```json
{ "$schema": "/schemas/settings/FamilyFoundry/models.json",
  "family": { "name": "Example Box", "category": "MechanicalEquipment", "template": "Mechanical Equipment", "placement": "OneLevelBased" },
  "parameters": { "Width": { "dataType": "Length", "value": "24in" }, "Pipe Size": { "dataType": "Length", "value": "1in" } },
  "types": { "Standard": {}, "Wide": { "Width": "36in" } },
  "datums": { "Ref. Level": { "normal": "Z", "isLevel": true }, "Center (Left/Right)": { "normal": "X" }, "Center (Front/Back)": { "normal": "Y" } },
  "forms": { "body": { "kind": "Prism", "center": ["Center (Left/Right)", "Center (Front/Back)"], "bottom": "Ref. Level", "width": "param:Width", "depth": "12in", "height": "18in" } },
  "connectors": { "pipe-supply": { "domain": "Pipe", "systemType": "HydronicSupply", "on": "body.top", "at": ["Center (Left/Right)", "Center (Front/Back)"], "shape": "Round", "diameter": "param:Pipe Size", "flowDirection": "In", "flowConfiguration": "Preset", "lossMethod": "SpecificLoss" } } }
```

## Method

1. **Read the submittal (`look({ kind: "pdf", path, page })`)** and cite page/table/detail for every modeled value. Tables give numbers; drawings give sides, offsets, and openings.
2. **Map sheet letters per table.** Letters (`A`, `B`, `C`) are local to one drawing and change meaning across pages. Name parameters by meaning (`Supply Opening Height`, `Cabinet Depth`), never by letter. Check openings fit their face and lettered sub-lengths sum to the drawn overall length.
3. **Inventory:** size columns = types; drawn openings = connectors; options = Yes/No toggles; clearances = nested `!Mechanical Equipment_Clearance_Rectangular_UH` per zone unless asked otherwise. Dropping one axis ("no 3-phase") never drops another (cabinet sizes).
4. **Parameters & missing data:** use firm `PE_*` shared parameters first; create a family parameter only when none fits and list it. Sheet dimensions are type parameters. **A value the sheet does not give gets no parameter, or stays visibly unset/blank, and is named in the reply. Never write a `0` that reads as data, and never work out an unstated value from other values.**
5. **Verify live (`family.look` + `family.loadTest`):** census per type and toggle state (connectors, flow direction, driving parameters, dangling connectors when off, orientation/origin, nested names/shared). Run `family.loadTest` in the sheet's units (`"mm"`/`"in"`/`"ft"`/`"cm"`/`"m"`). Put its measured table—overall solid `extents` (X/Y/Z; curved extrema approximate via face triangulation) and every connector's size, local `origin`, `normal`, and `direction`—beside the sheet's numbers, and check that lettered sub-lengths sum to overall length. If `extents` is `null` (`measurementNote` reports no visible 3D solids), never claim dimensions are checked—fix the missing solid first. Inspect PNGs (`look({ kind: "image", path })`) beside the submittal and check warnings, failures, and duplicate names before reporting done.
6. **Deliver:** save or copy the `.rfa` where asked, otherwise in the person's `Documents` folder (`C:\Users\<user>\Documents\<FamilyName>.rfa`). Give the full `outputPath`, the measured-vs-sheet table, unstated values, and parameters used in the reply, and offer to load it into the open project.

## Accessories & Revit laws

For optional accessories (mixing boxes, coils, curbs), present the three shapes if unchosen: nested+toggle (schedulable, host stubs/dangling connectors), host geometry (simple, unschedulable, dangling connectors), or ungrouped model group (clean connectors, not host-driven).

- Nested connectors are not host connectors and no connector hides: put accessory connectors on host-owned stubs locked to formula-driven planes, never on a nested instance face.
- Give every nested family a unique name (same names merge in a project).
- Rectangular connector width follows the host face, not the edge argument—rotate about its normal and check the census.
- Associate nested size parameters as instance parameters (type slots cannot associate).
- Re-set a parameter's value after labeling a dimension with it.
