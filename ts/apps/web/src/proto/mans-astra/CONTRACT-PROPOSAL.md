# Manual S and air distribution

## Recommendation

Make the zone binding the object the engineer reviews. Start with the reconciliation view when an import or a model changes. Keep sizing and air paths as views of that same binding. Generate the design sheet from reviewed inputs. Moving a room creates a zoning proposal and a request to rerun Manual J. Reallocating terminal CFM alone cannot calculate a new peak.

```text
Linked room → MEP Space → HVAC Zone → equipment instance → parent
                   │          │              │
              terminal IDs    │              └── rated point + quantity
                   │          └── RHVAC system + room rows
                   └── actual flows
                                 ↓
             binding diff → reviewed Work revision
                                 ↓
           sizing / airflow / ventilation / basis of design
                                 ↓
                parameter preview → transaction → readback
```

This is a proposal. The prototype uses browser memory, fixture readings and local edits. It calls no Revit operations and writes no project data. The operation names below would need script proof and generated contracts before registration.

## Owners and revision boundaries

| Contract                   | Authoritative inputs and identity                                                                                                                                    | Where it lives                                                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProjectConditions`        | Station, climate zone, outdoor cool DB, outdoor heat DB and optional WB, indoor cool DB/WB and heat DB, explicit °F, rule-set revision                               | Document-scoped Work in Host SQLite. RHVAC weather confirmation is a separate reading because Load Preview omits it.                                       |
| `Scope`                    | Stable scope key, label, included Space handles, envelope, area/volume sources, bedrooms, ACH50, OA strategy                                                         | Revit owns membership through `PE_Scope`. Work owns assumptions and references to measured geometry. One published schedule element per scope is optional. |
| `LoadImport`               | Immutable artifact hash, parser revision, source row number, system label, Mark tokens, room text, area, sensible/latent/net gains, loss, design CFM, warnings       | Host blob store for source bytes, Work references the accepted hash. Keep the prior hash for comparison.                                                   |
| `ZoneBinding`              | Linked room key, host Space handle, phase, Zone handle, serving equipment handles, Mark, parent and scope, reviewed import row references                            | Revit owns placed relationships. Work records proposed changes and confirmed matches against a document revision.                                          |
| `EquipmentSelection`       | Binding, type reference, proposed count, chosen rating reference, fan setting, party people and auxiliary strategy                                                   | Revit owns current type and placed count. Work owns the scenario until applied. Never infer quantity from a tag range.                                     |
| `CapacityCurve` / `DsbRow` | Manufacturer, model, nominal capacities, corrected sensible/net/heat Btu/h, fan CFM, entering and outdoor DB/WB, loop temperatures, combination, source hash and row | Versioned submittal or immutable DSB import. A manual point needs the same units, conditions and attribution.                                              |
| `OverrideRecord`           | Binding, field, computed basis, replacement, unit, reason, actor, time, source revisions, reset or reconfirm event                                                   | Work history. Preserve original readings and invalidate the affected override when its basis changes.                                                      |
| `AirflowBalance`           | Imported CFM, fan CFM, actual and proposed terminal values, residuals by Space and system, transfer endpoints                                                        | Pure TypeScript projection of immutable readings and Work.                                                                                                 |
| `VentilationCheck`         | Edition, jurisdiction, area and people basis, strategy, duty cycle, required and delivered CFM, difference, missing inputs                                           | Pure TypeScript projection with pinned rule tables.                                                                                                        |
| `BasisOfDesign`            | Scope, condition and import revisions, envelope, unique serving systems, peak basis, ventilation and exceptions                                                      | Pure projection, rendered by Web or Schedules. Publish only reviewed numeric and text fields.                                                              |

One domain package should serve the Web, Host and Pea. Persist commands through the existing Work owner in `pe.db`. Put disposable derived reads in `cache.db` only if measured cost warrants it. A sidecar may decode large vendor files into typed rows with source spans. It has no project state and makes no zoning or sizing decisions.

## Joining and engineering rules

1. Read the selected document and phase. A linked room key includes the link instance, source document and room UniqueId. A host handle includes document and element identity. Keep source and host coordinates distinct. Reject duplicate Marks within a binding scope and cyclic parents.
2. Parse the RHVAC A–L paste once. Use E–I and L, retaining reported net independently of rounding. Ignore building, zone, ventilation and miscellaneous return subtotals for room sums. Match a whole Mark token. A room order prefix may change. Require a reviewed room-number mapping or show candidates. Hold ambiguous matches, newly missing rooms and unallocated shared loads. Show both sides of the diff. A partial import must identify retained systems.
3. Resolve a DSB row at the exact design point and combination, then a supported catalog point, then an attributed manual entry. A changed condition or head combination invalidates the rating. Display provisional scenarios with their source. Never silently extrapolate. Compute parent load from distinct served systems once, with separate coincident peaks when provided. An N+1 pair shares a demand. Connected nominal capacity and corrected delivered capacity answer different questions.
4. Calculate each capacity/load ratio on unrounded Btu/h. Party adds 250 sensible and 500 net per guest by default. Osuri's conversion averages sensible and net capacity for a sensible shortfall. Strip demand uses the ceiling of deficit divided by 3,412 only above 1,000 Btu/h on eligible systems. Missing capacity, unsupported strips and zero denominators need explicit states. Treat the displayed bands as firm screening assumptions.
5. For separate OA terminals use supply + OA + signed transfer − return − exhaust. Mixed supply already includes OA. Pair every transfer with the opposite end and flag any unpaired amount. A zero residual is a flow check and cannot establish room pressure. Compare imported and proposed zone membership separately before summing terminals.
6. Apply the worksheet's IRC M1505.4.3 area/bedroom bands and 62.2-2016 comparison of 7.5 × people + 0.03 × ft². The example uses twice the governing rate for intermittent operation. Keep the −50% return latent adjustment separate from OA. The 62.1 example uses (Rp × people + Ra × area) / Ez. Sauna heat uses 15% of kW × 3,412.14. A/V uses 1.08 × CFM × positive ΔT. Keep specialty gains as proposals to RHVAC so an imported gain cannot be counted twice. Confirm local amendments, duty factors and applicable occupancy categories before issue.

## Proposed Revit operations

Define DTOs and metadata in `Pe.Shared.HostContracts`, collect document facts in `Pe.Revit.DocumentData` and keep transaction logic in a document-owned library. The generated catalog describes the operations. Availability comes from the targeted host.

| Operation                            | Input                                                                                                                                           | Result                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revit.mechanical.readBasis`         | Explicit session, document key, phase, optional scope keys, cursor and budget                                                                   | Document revision and open fence, linked room handles and transforms, names/numbers, Space handles, area/volume, Zone membership, equipment Mark/type/instance IDs, `PE_Parent`, `PE_Scope`, terminal handles, system classification, flow, Space association and native actual supply/return/exhaust readings where exposed. Include unbound and ambiguous rows. |
| `revit.mechanical.previewParameters` | Target, expected document revision and Work head, typed changes by handle, parameter GUID or built-in identity, old value, proposed value, unit | Field-level diff, ownership, storage/spec type, conversion, read-only and missing binding diagnostics, immutable plan digest. No writes.                                                                                                                                                                                                                          |
| `revit.mechanical.applyParameters`   | Same target, fresh open fence, expected Work head, reviewed digest and idempotent command ID                                                    | Revalidate expected values inside one transaction, roll back on conflict, return native operation evidence and touched handles. Reread affected fields and compare in display units before showing success.                                                                                                                                                       |

The equipment projection includes `Mark` as identity, `PE_Parent`, `PE_Scope`, `PE_SensibleLoad`, `PE_NetLoad`, `PE_HeatLoad`, matching `PE_*Cap` and `PE_*Ratio` fields, `PE_PartyLoad`, `PE_PartyRatio` and `PE_Auxiliary_kW`. Keep group totals out of per-instance summable fields. A model or quantity scenario requires separate type or placement work. Never change identity as a side effect of publishing results.

For Spaces propose `Space.DesignCoolingLoad`, `Space.DesignHeatingLoad` and `Space.DesignSupplyAirflow`. Treat Actual and Calculated values as read-only. **Live proof is owed** for each supported Revit version, including native setters versus parameter bindings, units and rounding, linked phase mapping, transfer and return classification, actual airflow aggregation after regeneration, grouped instances, schedule totals, undo, stale reads and rollback. Use a controlled dev session and a sacrificial document. No Windows or Revit claim follows from the Chromium drive.

## Integration

- **Schedules** consumes the reviewed projection by field identity and unit. A scope element can render the BoD after schedule behavior is proved. Keep a text export until then.
- **Family Foundry** supplies versioned submittal points keyed by family/type and manufacturer model. Corrected DSB values stay tied to a specific combination.
- **`/takeoffs` and `/rooms`** contribute area, volume, linked identity, phase and membership evidence. Deep links carry the same handles and revision.
- **`/ducts` and `/fans`** receive proposed CFM by terminal or fan handle with a design revision. They own network and fan-curve feasibility. Changed selection feeds a new comparison.
- **Pea** uses the same import, bind, select, override, propose-flow and preview commands as the engineer. A feed change invalidates affected projections. Explain one mismatch with its contributing rows and revision, then let the engineer edit or undo it.

## Fixture limits

The Chadds Ford summary publishes 15 of 36 fan-coil load rows. The remaining allocation uses fan size and preserves the published building totals of 493,649 net and 484,019 heat. The other coil models and party counts come from the seed. Room splits outside excerpted rows, terminal readings, zoning differences and some fan settings are illustrative. No Revit snapshot was supplied.

Osuri's design envelope is 8,600 sf with 84,747 ft³ at 3 ACH50. Its separate ventilation sheet uses 7,605 sf. Six people reproduce 273.15 CFM. Six bedrooms are a scenario consistent with the published 150 CFM IRC result. The seed has four bedrooms. The prototype separates Primary Suite and A/V for inspection and retains the original dwelling envelope. Specialty inputs and firm screening limits are editable assumptions. These comparisons do not certify compliance.
