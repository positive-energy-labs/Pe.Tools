# Contract Proposal: Manual S, Equipment Selection, Airflow Balancing & Ventilation Workbench (`mans`)

> Companion architecture proposal for `/proto-mans-neon` (`ts/apps/web/src/proto/mans-neon/`).
> Grounded in Pe.Tools' real architecture (ADR 0067 `pe.db` + `Work`, ADR 0071 stateless reads + real-scope Work, ADR 0072 portable `@pe/host-core`) and Positive Energy's real project evidence (`Chadds Ford`, `Osuri`, `Cleremont`).

---

## 1. Canonical Data Model & Authority Boundaries

The core mistake of the legacy Excel + Schedule XL workflow is duplicating the same engineering fact across 4–5 tabs and breaking when Revit or RHVAC changes. We split every fact into **three strict layers** with one owner per fact:

| Domain Concept                     | Canonical Type                                                                                | System of Record                                    | Persistence / Runtime                                                                                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| **Project & Firm Conditions**      | `ProjectConditions`, `FirmConstants`                                                          | Engineer / Firm                                     | Host `Work` (`document` scope in `pe.db`) + optional mirror to Revit `ProjectInformation` (`PE_Station`, `PE_ClimateZone`, `PE_CoolODT`, `PE_HeatODT`, `PE_CoolIDT_DB/WB`, `PE_HeatIDT`)                             |
| **Building Scopes (BoD)**          | `ScopeRecord`                                                                                 | Engineer + Revit                                    | Revit `PE_Scope` parameter on Spaces & Mechanical Equipment + Host `Work` scope metadata (`ach50`, `ventStrategy`, `envelopeSummary`). Area, volume, and bedroom counts derive from linked Revit Rooms / MEP Spaces. |
| **Zoning & Identity ("The Knot")** | `ZoneBinding` (`Room → Space/Zone → Mark → PE_Parent`)                                        | **Revit Document**                                  | Witnessed live via `Pe.Revit.DocumentData` read op; never re-authored in Excel.                                                                                                                                      |
| **Manual J Load Snapshot**         | `LoadImport` (`ParsedRhvacRow[]`, `sha256`, `importedAt`)                                     | **RHVAC (read-only input)**                         | Immutable content-addressed blob in Host `BlobStore` + parsed normalized snapshot in `Work`. Parsed by a **pure deterministic TS parser** (`parseRhvacPreview`).                                                     |
| **Manufacturer Capacities**        | `CapacityCurve` / `DsbRow` / `ModelCatalogEntry`                                              | Manufacturer / Firm                                 | Precedence: `Explicit Override` → `DSB Import Row` (condition-corrected) → `Family Foundry / Project Catalog` (`× Qty`). Stored as typed JSON in `Work` / Firm Settings (`Settings/EquipmentCatalog/*.json`).        |
| **Equipment Selection**            | `EquipmentSelection` (`tag`, `model`, `qty`, `parentTag`, `people`, `notes`)                  | Engineer (staged in `Work`, applied to Revit)       | Shared Human+Pea `Work` (`useWork()` over `/feed?after=<seq>`); applied to Revit Mechanical Equipment Type/Instance parameters.                                                                                      |
| **Auditable Overrides**            | `OverrideRecord` (`field`, `value`, `reason`, `author`, `baselineHash`, `stale`)              | Engineer (Host `Work`)                              | Never silent overwritten cells. Each override binds to the `baselineHash` of the underlying RHVAC/DSB input; re-importing RHVAC automatically flips `stale = true` when the underlying value moves.                  |
| **Three-Truth Airflow Balance**    | `AirflowBalance` (`rhvacCfm`, `equipFanCfm`, `terminalSupply/Return/Exhaust/OA/Transfer`)     | **Pure TS Calc Engine** joining Revit + RHVAC + DSB | Computed deterministically on read/edit; flags `"Update ManJ Airflows"` whenever `                                                                                                                                   | rhvacCfm - dsbFanCfm | ≥ 5 CFM` and flags room pressure hazards (`Supply + OA − Return − Exhaust − Transfer`). |
| **Ventilation & Weird Loads**      | `VentilationCheck` (`IRC M1505.4.3`, `ASHRAE 62.2-2016`, `ASHRAE 62.1`, `Sauna`, `AV Closet`) | **Pure TS Calc Engine** + `Work`                    | Pure functions over Revit Space area/bedrooms/occupancy + user-staged weird-load injections (`miscSensInjectedBtu` feed into unit Manual S loads).                                                                   |
| **Basis of Design & Sync Plan**    | `BasisOfDesign`, `RevitParamWriteRow[]`                                                       | **Derived Projection**                              | Generated live from canonical state; replaces `M_BOD_*`, `FOM_*`, and `M_Room_Load*` Schedule XL fixed ranges.                                                                                                       |

### Four-Rule Contract That Unties "The Knot"

To guarantee deterministic diffing between Revit and RHVAC without relying on fragile row offsets or manual sorting:

1. **Revit `Mark` is the sole unit tag** (`FC-4`, `IU-3A`, `WWHP-1-4`, `WS-1`, `UH-2-4`).
2. **Every RHVAC system name contains the tag as a whole word** (`System 1 Golf Sim FC-4`, `System 37 Wine 003 WS-1, WS-2`). Multi-tag systems split cleanly via whole-word token extraction.
3. **RHVAC room names carry the Revit room number suffix (or prefix after the RHVAC index)** (`1-Golf Sim 005`, `106-Sauna 228`), enabling exact room-level membership diffing rather than system-only totals.
4. **Revit MEP Spaces carry HVAC Zone / `PE_System` and `PE_Scope`; Mechanical Equipment carries `PE_Parent` and `PE_Scope`**, letting parent plants (`WWHP-1-4`, `B-1-2`, `OU-3`, `OU-4`) sum children automatically without modeled hydronic/VRF piping.

---

## 2. Exact Revit Host Operations Needed

Follows the Pe.Tools Document Data Ladder (`Context` → `Catalog` → `Relation/Matrix` → `Apply`), exposed as C# `[Op]` endpoints in `Pe.Shared.HostContracts` backed by `Pe.Revit.DocumentData` collectors and `Pe.Revit.Global` writers.

### Read Operations (Stateless, `FeedDep`-Tagged)

1. **`mans.readModelTopology`** (`FeedDep: ["spaces", "mechanical-equipment", "air-terminals", "project-info"]`)
   - **Returns**:
     - `projectInfo`: Revit station/site metadata + existing `PE_*` ProjectInformation params.
     - `spaces[]`: `elementId`, `linkedRoomId`, `number`, `name`, `level`, `areaSf`, `volumeCf`, `hvacZoneName`, `peScope`, `peSystem`, `designCoolingLoad`, `designHeatingLoad`, `designSupplyAirflow`, `actualSupplyAirflow`, `actualReturnAirflow`, `actualExhaustAirflow`, `spaceType`, `occupancy`.
     - `equipment[]`: `elementId`, `mark`, `familyName`, `typeName`, `modelParam`, `placedInstanceCount` (grouped by Mark prefix/range when needed), `peParent`, `peScope`, `peSelectedModel`, `peSensRatio`, `peHeatStripsKw`, `systemCategory`.
     - `airTerminals[]`: `elementId`, `spaceId`, `systemName`, `flowClassification` (`Supply` | `Return` | `Exhaust` | `OA`), `flowCfm`, `familyType`.
   - **Why one batched collector**: Eliminates N+1 Revit thread hops and guarantees one consistent `DocumentClock` witness for the three-truth airflow join.

2. **`mans.readCatalogFromFamilies`** (`FeedDep: ["families"]`)
   - **Returns**: Loaded Mechanical Equipment family types with any authored submittal capacity curve parameters (`PE_Cap_Sensible`, `PE_Cap_Net`, `PE_Cap_Heating`, `PE_Rated_CFM`, `PE_Nominal_Btu`, `PE_Voltage`, `PE_MCA_Breaker`).

### Write Operations (Fenced via `OpenFence` + `OpAttempt` Save Evidence)

3. **`mans.applyEquipmentParameters`**
   - **Input**: `Array<{ elementId: string; mark: string; params: Record<string, string | number> }>`
   - **Writes**: `PE_SelectedModel`, `PE_Parent`, `PE_Scope`, `PE_SensibleLoad`, `PE_NetLoad`, `PE_HeatingLoad`, `PE_SensibleCap`, `PE_NetCap`, `PE_HeatingCap`, `PE_SensRatio`, `PE_NetRatio`, `PE_HeatRatio`, `PE_PartyRatio`, `PE_HeatStripsKw`, `PE_OverrideFlags`.
   - **Transaction**: Single atomic Revit transaction (`"Pea · Sync Manual S Equipment Parameters"`), returning `AttemptSaveEvidence` + `touched` IDs so `SyncDigestStore` invalidates affected schedules immediately.

4. **`mans.applySpaceDesignLoads`**
   - **Input**: `Array<{ spaceId: string; designCoolingLoadBtu: number; designHeatingLoadBtu: number; designSupplyAirflowCfm: number; peSystemTag?: string; peScope?: string }>`
   - **Writes**: Built-in `Space.DesignCoolingLoad`, `Space.DesignHeatingLoad`, `Space.DesignSupplyAirflow` + shared `PE_System` / `PE_Scope`.
   - **Live Revit API Proof Required (`windows-desk` lane)**:
     - Verify whether `Space.DesignCoolingLoad`, `Space.DesignHeatingLoad`, and `Space.DesignSupplyAirflow` are writable when `Space.DesignCoolingLoad` is switched from `Calculated` to `Specified` via `EnergyAnalysis` / `BuiltInParameter.ROOM_DESIGN_COOLING_LOAD_PARAM` (and confirm internal unit conversion: Revit stores loads in Watts/BTU internal units `UnitTypeId.BtuPerHour` and airflow in `ft³/s` `UnitTypeId.CubicFeetPerMinute`).
     - Confirm whether linked Architectural Rooms require `Space` boundary sync (`SpaceSeparator` / room-bounding link flag) before `ActualSupplyAirflow` rolls up placed Air Terminals.

5. **`mans.applyBodScopeSchedule`** _(Optional Phase D)_
   - **Input**: `Array<{ scopeId: string; scopeElementId?: string; fields: BasisOfDesignFields }>`
   - **Writes**: Updates one dedicated placeholder annotation/generic-model family instance per scope (`PE_BoD_Scope`), allowing a native Revit Schedule to render the Basis of Design block and retiring CTC Schedule XL completely.

---

## 3. Clean Product Integration Seams Across Pe.Tools

Rather than turning `mans` into a monolith, each adjacent Pe.Tools product owns its natural half of the workflow through `@pe/host-contracts` and shared `DocumentKey` URLs:

| Adjacent Surface                                     | Integration Seam                                                                                                                                                                                                                                                                                                         | Data Flow Direction                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Family Foundry (`/families`)**                     | Submittal capacity curves & shared-parameter definitions (`PE_Cap_*`, `PE_SensRatio`, `PE_HeatStripsKw`, `PE_Parent`, `PE_Scope`) live in Family Foundry profiles.                                                                                                                                                       | **FF → ManS**: `mans` reads typed catalog curves directly from FF submittal tables / loaded families instead of nested Excel `IF()` chains. **ManS → FF**: flags missing `PE_*` shared parameters on placed equipment families with a one-click jump to add them.                                                                   |
| **Native Revit Schedules (Replacing Schedule XL)**   | Because `mans.applyEquipmentParameters` and `mans.applySpaceDesignLoads` populate real Revit parameters, native Mechanical Equipment and Space Schedules render `FOM_FanCoils`, `FOM_Wine`, `FOM_Plant`, `FOM_Party`, and `Room Loads` directly with zero Excel links, zero `#REF!`, and zero frozen `FOMs_Temp` copies. | **ManS → Revit Schedules**: One atomic write updates every sheet schedule and enables Revit Color Fill Plans colored by Manual S Ratio (`<0.95` red, `0.95–1.25` green, `>1.35` amber).                                                                                                                                             |
| **Rooms & Takeoffs (`/rooms`, `/takeoffs`)**         | Rooms/Takeoffs own architectural room extraction, bounding, envelope area/volume takeoffs, and room-to-space verification.                                                                                                                                                                                               | **Rooms/Takeoffs → ManS**: Supplies verified room areas, volumes, bedroom counts (eliminating `COUNTIF(*Bedroom*)` hacks), and envelope assemblies for BoD + IRC/62.2 calcs. **ManS → Rooms**: Deep-link from any drifted room row straight to `/rooms?room=<id>` to inspect boundaries.                                            |
| **Ducts & Duct Systems (`/ducts`, `/duct-systems`)** | Ducts own static pressure loss, duct sizing, and terminal-to-system topology.                                                                                                                                                                                                                                            | **ManS ↔ Ducts**: `mans` establishes authoritative `Design Supply Airflow` per system and per room (`RHVAC` reconciled with `DSB Fan CFM`). `/ducts` reads that target CFM to size trunks/runouts and reports back `Actual Supply Airflow` + external static pressure (`ESP` vs. unit `Max Fan ESP Setting 0.30/0.50/0.80 in. wg`). |
| **Fans (`/fans`)**                                   | Fans own exhaust/ERV fan schedules, CFM/ESP selection, and complete-claim writes.                                                                                                                                                                                                                                        | **ManS ↔ Fans**: Whole-house IRC M1505.4.3 / ASHRAE 62.2 / 62.1 required OA & continuous exhaust CFM feed directly into `/fans` as target duty points, and selected ERV supply CFM flows back into `mans` compliance checks.                                                                                                        |

---

## 4. Recommended Implementation Cutover Order

1. **Pure TS Domain Package (`@pe/mans-domain`)**: Extract `calc.ts` (RHVAC parser, Manual S ratio + strip + party + plant rollup engine, IRC/62.2/62.1/Weird-Load calculators, Four-Truth diff engine) with zero UI/Node dependencies and deterministic test fixtures from Chadds Ford, Osuri, and Cleremont.
2. **Revit Read Collector + Parameter Write Proof**: Run a `windows-desk` Revit session proof confirming `Space.Design*` writability and unit conversions (`Btu/h`, `CFM`), then register `mans.readModelTopology` and `mans.apply*` in `Pe.Shared.HostContracts`.
3. **Product Route Graduation**: Graduate the winning UI paradigm(s) from `/proto-mans-neon` onto a real `<WorkRoute>` backed by `useWork()` + `/feed?after=<seq>` (so Pea and the engineer co-edit equipment selections, overrides, and airflow balances with one shared undo stack).
