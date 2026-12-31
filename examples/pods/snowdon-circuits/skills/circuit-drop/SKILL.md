---
name: circuit-drop
description: Read electrical circuits on a disposable copy and compare copper-only voltage drop (#14-1/0 AWG, K=12.9). Excludes reactance, ampacity, derating, and aluminum conductors; worksheet comparison only, not code conductor selection.
---
# Circuit voltage drop

Use this Pod to teach or adapt a circuit worksheet. Open the person's own licensed electrical sample and save a disposable copy first. Never ship the model or pre-recorded results.

1. Open `page:@snowdon-circuits/pages/tour` on the document, from the app's top bar or with `pe_do` and the document key. Read the current target with `await pe.target()` and capture the opening with `await pe.documentAct()` before preparing inputs. Use the target in the Page address.
2. Read `revit.catalog.electrical-circuits.roster` with `filter.panelNames` naming the requested panels for identities and connected load/wire ids. Run `script:@snowdon-circuits/src/Census.cs` with `pe_do` and the document key for numeric volts, apparent amperes, path feet and material. Join by circuit id; do not parse localized display strings as measurements.
3. Select a circuit. `revit.context.show-elements` highlights its members. Run `script:@snowdon-circuits/src/InspectRun.cs` with `pe_do` and the document key to inspect the current Revit selection.
4. Show the reading's document and time beside the table. Null is unavailable. Unsupported conductor sizes, parallel runs and missing material need explicit overrides before calculation. Explain that the copper K method excludes reactance, ampacity and derating.
5. A conductor override changes the worksheet only. For a native wire proposal, revalidate the bound exact document and its copy-only title, read the native parameter through a dry run, and show the edit. Only an explicit human approval can issue the wet `revit.apply.parameter-values` call with expected evidence. Refuse read-only native Wire Size; never fake a wire change with Comments.
6. Read back after a successful native change.

Edit the authored sources in place. Give a separate derivative its own manifest id. Retain versioned reducer events and deterministic package gates. Prove a new reading against the actual document; the shipped example records no findings about any sample.
