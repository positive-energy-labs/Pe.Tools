# Foundations map

Plan for the shared core and the products that return on it. Delete this file when the effort ends, after its rulings are promoted to ledgers and ADRs. Draft 3 of sections 1 to 9 was signed by six design threads on 2026-12-24; the owner then answered the open questions (R19 to R42) and accepted the phasing in section 10, and the six acknowledged that diff. Where section 6 and section 10 disagree, section 10 is the order of work. Shared decisions are specified in [ADR 0079](../../adr/0079-recorded-decisions-are-write-once-files-in-the-project-home.md). Prototype screens and fixtures are not linked here.

## 1. Intent

| id |  |
|---|---|
| I1 | Promote the concept of every cleanroom route (Sheet, Standards, Family Foundry, Open, Sizing, Space) and the load, duct and fan work. None falls off this map. Some are needed first as targets; the rest stay listed with a phase. |
| I2 | The archived routes (Schedules, Family, Captures) were archived only to clear the repo while the core was rewritten. They come back, and stronger. |
| I3 | Shared primitives are paid for up front so later products hook in and every product gets the same fix or feature for free. Effort alone is not a reason to defer a primitive the target shapes need. |
| I4 | The fewest sources of truth that give the capability. One stored truth per kind of fact; every view derives from it. |
| I5 | The test of the core: when Pea builds the seventh product, nearly all its effort goes into that product's own engineering and experience. |
| I7 | Open at the core: a Pod can share and read anything that exists. Surfaces and mechanisms are unified as far as they go. Not every Pod needs stored state or an open Revit document. |
| I8 | New homes and new addresses must be cheap to add; the owner expects to add more homes soon. No gross workarounds: every deep piece is done properly. |
| I6 | No route on main has yet reached good enough. Main's routes are compile targets, not designs to preserve. |

## 2. Rulings in force

### Ruled before today

| id |  |
|---|---|
| R1 | A Pod and a built-in are one product record (ADR 0078, unpublished, commit `e1897cfda`). |
| R2 | One edit path: the host resolves an edit by cell, for people, Pea and Pods alike. |
| R3 | Value kinds belong to the kind, not the column. |
| R4 | Stop never syncs. Sync is deliberate and informed, and is never restricted. |
| R5 | Delete the script refusal in `HomeDoor`. No replay engine. |
| R6 | Engineering identity must be right, whatever it costs in the SDK. The mechanism was left open. |
| R7 | Readers do not assemble their own input machinery freehand. Readings, and anything else that exists, are open to Pods (I7). |
| R8 | Every Revit operation records exactly what it changed, and what was asked. |
| R9 | Pins (a decision held against the reading it was made from) are part of the design the owner was on board with. |
| R9b | "CFM is never derived" (2026-09-24) is kept: "probably yes", pending use in the field. R16 is how a report's number gets in. |
| R9c | ACCA tables are private. They stay out of every distribution, so calculated loads run only where the tables are installed. Imported and recalculated loads stay distinguishable. |
| R10 | No holds, approvals or confinement in the host; scripts keep raw transactions (ADR 0077). Extensible Storage stays banned except duct loss coefficients. |
| R11 | A room is the unit an engineer assigns supply and return CFM to. It is not a load-calculation unit and not a Revit Space (2026-09-24). |

### Ruled today

| id |  |
|---|---|
| R12 | A shared home may hold write-once decision files. ADR 0037 rule 6 gets a narrow amendment; SQLite, Work and mutable logs stay out of shared homes. |
| R13 | The project tier is a first-class home. The clause in ADR 0078 saying folder project storage was ruled out is struck; no such ruling exists. |
| R14 | Pilot the core on Ducts rulings. Sheet is the first route back. |
| R15 | Pea stages by default. It applies when told to, or when given permission up front. Review is a state on a value, never a refusal by the host. |
| R16 | A person or Pea may set a room's CFM to the load report's number with one click, as a recorded decision naming that report. No silent sync. |
| R17 | The 2026-12-20 deferral of family UI work is lifted. |
| R18 | The offline-for-an-hour Drive test runs later and does not block the start. |

### Ruled 2026-12-24, after the grill

| id |  |
|---|---|
| R19 | A recorded decision stores the input values it was made against, with units, the elements it covers and the calc version, so needs-review can say what changed. Two different values for one thing both show; the later is used until someone closes it. (Was Q1.) |
| R20 | When a model appears at a new path, Pe asks once: moved or copy. A copy starts with its source's decisions and then diverges. (Was Q7.) |
| R21 | Old stored records are dropped: Ducts rulings keyed on numeric ids, and old Work. (Was Q11.) |
| R22 | "sdk changes are encouraged everywhere it is the deeper proper fix. never work around it." The change tracker records `UniqueId`, so deletions are recorded. (Was Q11.) |
| R23 | The shared project folder gains two things only: recorded decisions, and the source documents they cite. Both are write-once and named by hash. Receipts stay on the machine that wrote them and snapshot bundles are not built yet. The owner: "I just dont want to grow a bunch of new SoT. I'd rather keep it simple and compromise." This is narrower than the recommendation the owner accepted, at the owner's stated preference; say so if it should be wider. (Was Q9.) |
| R24 | The product stance line becomes: Pea acts without asking and stages what it changes; it applies when told or permitted. |
| R25 | J1's two-machine gate is two locals on the one Revit PC, plus files crossing to the Mac over real Drive. A second Autodesk sign-in by a coworker is owed. |
| R26 | Authorised scope: the shared core (W1), Open (W2), and the design rounds for Family Foundry and Standards (W3). The launch waits on W0 landing and the owner's approval of the crusade's stance table and plan. |

### Ruled provisionally: revisit with real data and engineers

> The owner: "yes mostly, but a little less emphatically bc i think they tie in some product decisions that really need real world feedback from real data and engineers." Build each in its smallest shape and expect to change it.

| id |  |
|---|---|
| R27 | Pea's standing permission to apply is per user and per product and defaults to stage. No guard on a Pod setting it: "i thought we deleted pod trust entirely, to me it feels unnecessary and theatrical." (Was Q2.) |
| R28 | A teammate sees recorded values only, never values Pea has merely staged on someone's PC. (Was Q10.) |
| R29 | Put-back limits as S6 states them. The owner: "what you said sounds right but its not rly clicking for me. i think its fine but we should pay attention." Watch J2 and the first real use. (Was Q15.) |
| R30 | The one click proposes `CFMSupplyActual`, shows heating and cooling beside it, and records which was chosen. An engineer still has to confirm what "Actual" means in the load program. (Was Q17.) |
| R31 | Matching report rooms to Pe rooms is a recorded fact. Several report rooms to one Pe room sum; one to several needs the engineer's shares; unmatched rooms are listed. (Was U1.) |
| R32 | Pea proposes which room each terminal serves from position and the engineer accepts. A room's CFM splits equally among its supply terminals as a proposal; the engineer's shares are recorded. (Was U6.) |
| R33 | A paste where one target cell's draft is stale stages nothing and names the cell. (Was Q16.) |
| R34 | A decision recorded with Revit closed uses the last Autodesk sign-in this machine saw, and is refused on a machine that has never seen one. (Was U4.) |
| R35 | Pieces with no W1 journey: the Hydronic Pod gets a grid in J4. The person's own edits in Timeline, the source viewer and the re-planning job go with Sheet and Standards. A Revit-parameter home for a Pod cell waits for the first Pod that needs it. Snapshot bundles wait until a project nears a few hundred decisions. Publishing receipts is dropped from W1 by R23. (Was Q18.) |

### Defaults taken without objection

| id |  |
|---|---|
| R36 | Space is a capability inside Ducts, not a route. (Was Q3.) |
| R37 | Evidence is a shared decision with its source document stored by hash; a typed value that disagrees marks it contradicted. (Was Q4.) |
| R38 | A standard is a versioned firm file plus a per-project adoption record. (Was Q5.) |
| R39 | One Family Foundry proposal is one decision, never one row per type and value. (Was Q6.) |
| R40 | Loads ships as a report importer everywhere and calculates only where the firm has installed its own ACCA tables. (Was Q14.) |
| R41 | One copy-rehearsal wave lands before Family Foundry's save-and-load wave, and no more. Continuous gestures and custom column content are designed into the cell-kind seam now and built with Sheet's first wave. (Was Q12, Q13.) |
| R42 | Captures gets its own design round in W6; parameter tables and the grille product are placed then. The Sizing prototype's latent credit waits for a firm engineer at Sizing's round 3. (Was Q8.) |

## 3. What was observed today

| id |  |
|---|---|
| E1 | Revit 2026.5, synthetic models. **Synchronizing renumbers elements** when two locals used the same `ElementId`. `UniqueId` holds. Ducts verdicts on main are keyed on `ElementId:connector`, and the SDK change tracker records numeric ids only. |
| E2 | Splitting: ducts and pipes keep the original id on the end side (60 of 60), walls on the start side. The new piece gets a new `UniqueId` and a copy of every parameter value. Copies behave the same. Type change, resize, move and adding a fitting keep the id. |
| E3 | A file-based central has no identity of its own. A Save As copy matches its source on every id Revit exposes; only the central's path differs. `ProjectInformation.UniqueId` is identical across unrelated projects from one template. |
| E4 | Version GUID plus save number names one synchronized state and is equal on every local after reload. |
| E5 | A hidden value on Project Information can be read by another local without borrowing. A write while another user holds the element returns `RolledBack` with no exception (other user simulated). A write refused as out of date rolls back and leaves the element borrowed. |
| E6 | `Application.Username` is the Autodesk sign-in and cannot be edited in Options. |
| E7 | Google Drive, shared drive, two machines, both directions: 953 hash-named files sent, 953 arrived whole. One file crosses in 11 to 33 seconds. A burst of 200 took up to 145 s to a Windows PC and 277 s to a Mac. |
| E8 | First read of files a machine has never seen costs about 0.7 s a file on Windows and 1.3 s on a Mac. |
| E9 | Drive gives no signal that separates nothing new from not syncing. Temporary names travel to other machines. A killed writer's half file uploads under its final name. Different bytes written to an existing name silently replace it. Paths of 294 characters or more fail. |
| E10 | Six cleanroom reviews, same verdict each: concept sound, hardest claims exist only in fixtures, one real end-to-end case needed before it is a build target. |
| E11 | On main: Loads has no importer, nothing supplies room airflow to Ducts, Rooms sync is blocked by a hard-coded null, a ducts ruling made on one PC is invisible on another, and two coworkers' edits can carry the same author key. |

## 4. Architecture

### Where each kind of fact lives

| id | Kind of fact | Home | State |
|---|---|---|---|
| A1 | A value applied to the model | A Revit parameter on the element or type | works |
| A2 | A draft | Work, on one machine, with undo | works |
| A3 | A firm or project standard | A settings file in the firm or project home, through the one write door | in code; project home unproven with a coworker |
| A4 | A decision or a declared fact (for example a U-value for a window in a linked model, which cannot be a parameter): who, what, why, against which reading, reviewed or not | One write-once file per decision in the project home, named by its content hash. Each machine folds them into its local database. | new |
| A7 | A source document or a crop of one (a cut sheet Pea read) | A file in the project home named by its content hash. Decision files refer to it by that hash, so a teammate can open the citation. | a hash-named blob store exists locally; sharing it is new |
| A8 | A receipt of what was written to Revit | Kept on the machine that wrote it, at once, including unsynchronized work and uncertain outcomes. Not published to the project home (R23). | local receipts exist per product |
| A5 | A calculated value, or needs review | Nowhere. Recomputed. | Ducts only |
| A6 | Which project home and decision set a model belongs to | One stamp on Project Information, written once at binding | home pointer exists; set id is new |

### The six shared subsystems

| id | Subsystem | What it must do | Starts from |
|---|---|---|---|
| S1 | Product record | One declaration for Pods and built-ins; `pe.cells`; settings; discovery; recorded reads; delete legacy Page state. A cell can be marked recordable (S3). Three unifications are owed here: a Revit-parameter home for a cell, the grid available on a Page, and a generated route list. History records native reads like a page load or a save. The standing permission in R15 is added by the platform to every product that can apply or record, and covers both; it is a user-tier setting, defaults to stage. It is an ordinary user setting with no guard on who sets it: ADR 0077 removed Pod trust (R27). | The parked one-product-record campaign, re-briefed so the author is the person key |
| S2 | Identity | **Element:** `SubjectRef` on `UniqueId` everywhere, no numeric ids, no positional keys; each decision carries a fingerprint of its element, so a changed shape is detected even when the id survived (the kept half of a split) and a split or redraw can be suggested for rebinding, never rebound silently; an ambiguous split goes to review until the field says what it inherits (U2). **Linked elements:** shared files never hold a document key, because it differs on every PC; they hold the decision-set id, the link instance's `UniqueId` and the element's `UniqueId`. **Model:** a minted decision-set id in the stamp; when the stamped central path differs, ask once whether the model moved or is a copy; a copy starts a new set that begins from its source's decisions. **Person:** the Autodesk sign-in, kept as an unverified claim. **Model state:** version GUID plus save number. | `SubjectRef` (ADR 0035); E1 to E6 |
| S3 | Decisions and review | A Record verb turns a draft into a decision file. Each file names the one it replaces; a change of mind or a withdrawal is a new file. A value is contested when more than one unreplaced file exists for one subject and cell with different values; both are shown, the later one is used where one number is needed (ties broken by hash), and it closes with a file naming both. A staged value is never a decision file. Pea records only when told or permitted up front; its value is then in effect and shows as unreviewed. Review state holds proposed-by and accepted-by separately, and accepting is a new file. Apply's summary counts values Pea wrote that nobody has reviewed. Each file carries its label and unit so it reads without the product that wrote it. Readers accept only whole, hash-named files. A snapshot file bundles old decisions for first open. Each teammate shows a last-heard-from time. Undo stops at a recorded step. A change review list is the one shared screen for this: before and after by kind, reach, refusals, keep or drop by keyboard. | `mergeAdoption`; Work edit metadata; E7 to E9 |
| S4 | Readings | A product publishes its outputs as a named reading with fields and units. Input assembly is shared, not written per product. A decision stores the input values it was made against, with units, the set of members the calculation searched, and the calculation's version, so a room added to a system is seen even when no stored value changed. Needs-review is computed by comparing them with today's reading, within the field's tolerance. When the reading cannot be produced on this machine, the product says it cannot check, never that nothing changed. One shared field list; adding a field has a measured cost. | The read door; `resolveValue`; Ducts input assembly (about 1,800 lines to replace) |
| S5 | Editing and interaction | The one edit path (R2). A cell id names the write target, never the row, so one type parameter shown in six rows is one cell. Staging across drafts is atomic; applying across Revit and a firm file is not, and reports each home's result. Grouped undo per author, with one gesture id linking the draft's members to the later requests and outcomes. A home can be added without changing callers (I8). Kinds own display, diff and shape. Measured fields. The grid with logical selection, viewport access and reveal without focus. Schema-aware comparison, including inside lists. A source viewer (page, crop, highlight) beside a value. | Work rows; the existing grid; three unit parsers to merge; the host half and tests of branch `t3/editable-settings-grid` |
| S6 | Revit execution and the write record | One shared transaction helper that returns not-committed with its reason and names any element left borrowed. Each request and its before and after are kept locally at once, keyed on `UniqueId`, with the real outcome and any gaps; they stay on the writing machine (R23). **Put back** happens only when the current value still equals what the receipt wrote; otherwise both are shown. It is honest about its limits, and says cannot-put-back before applying: a declared parameter write can be put back; a type change restores the type but not lost instance values or rerouted fittings; elements a script created can only be deleted; a script's edits and deletions cannot be put back, because Revit reports them only afterwards. A multi-step job re-plans from current state until its plan is empty and reports what was left. The person's own edits and Revit undo are visible in Timeline. | The revit-record brief, waves 1 and 2; E4, E5 |

### Transport

| id |  |
|---|---|
| T1 | Decision files travel by the project home on the firm's Google Drive. The file format does not depend on the carrier. |
| T2 | Move to the hosted backend ADR 0072 already plans if a file is lost or arrives partial, single decisions regularly take over five minutes, or the missing sync signal (E9) causes real harm in the pilot. |

## 5. Every product

Phase letters are explained in section 6. "Not reviewed" means this round did not study it; it stays on the map and nothing here changes it.

| id | Product | On main today | Target | Needs | Phase |
|---|---|---|---|---|---|
| P1 | Duct systems and duct loss | Routes `duct-systems`, `duct-loss`. Largest product (about 33,000 lines). Rulings stay on one PC; verdicts keyed on numeric ids. | Rulings shared and keyed on stable identity; input assembly on shared readings | S2 S3 S4 S6 | A, as the pilot |
| P2 | Fans | Route `fans`. Shipped editable sheet with a real Revit write. | First proof of the edit path and review state on a product that already writes | S3 S5 S6 | A, then B |
| P3 | Loads (Manual J) | Engine built to ACCA Manual J; no importer | Publishes a named load reading: from the report first, from the engine second and only where the tables are installed (R9c). The engine's house contract needs a source per input and must accept missing values first. | S4 | A for the reading, then B |
| P4 | Sizing (Manual S) | Cleanroom only | Choose equipment against the load; overrides recorded with their basis; flagged when the load moves | S2 S3 S4 S5 S6 | B; round 3 design during A |
| P5 | Rooms | Route `rooms`; sync blocked by a hard-coded null | The room list Sizing and Ducts key on (R11); needs a mapping to the load report's rooms | S2 S3 S4 | A for the room list and mapping (J3), then B |
| P6 | Takeoffs | Route `takeoffs`; the owner recalls it showing room shapes in cells | Not reviewed. First user of the shape kind in S5. | S2 | B |
| P7 | RHVAC Compare | Route `compare`; a portable Pod | Source of the load report revisions. Its report reader is the first load reading. | S1 S4 | A for the report reader (J3), then B |
| P8 | Sheet | Schedules route archived; cleanroom round 2 | Spreadsheet over schedules; a cell is the parameter; PDF evidence stays attached | S2 S3 S5 S6 | A for one slice (J5); the route is first in C |
| P9 | Standards | Cleanroom only | Versioned firm standards with per-project adoption and exemption records | S2 S3 S6 | C; round 3 design during A |
| P10 | Family Foundry | Route `families`; Family route archived; cleanroom round 2 | Build and repair families from a cut sheet, citations kept | S2 S3 S5 S6 | C; round 3 design during A |
| P11 | Open | Cleanroom only; live mode sends the wrong options | The host computes the launch plan; the screen prints it | S6 only | D, after the stop, sync and dialog slices of S6 land |
| P12 | Space | Pins and pictures on main; a multi-route router with no screen | A capability opened from Ducts and Placement, not a route | S2 S3 | B, inside Ducts |
| P13 | Placement | Ledger `mep-placement`; a Pea skill | Not reviewed. Host for the Space capability. | S2 S6 | B |
| P14 | Pods platform and Pages | Routes `pods`, `page`; campaign parked at sign-off | An outside Pod inherits every shared subsystem, the grid included, by declaring it | S1, then all | A, as a proving journey |
| P15 | Captures | Route archived | Not reviewed and no cleanroom. Comes back (I2); needs its own design round. | unknown | after C |
| P16 | Parameter tables, wood floor grille | Feature ledgers; no route on main | Not reviewed | unknown | unplaced |
| P17 | Pea and the shell | Routes `pea`, `find`, `ops`, `settings`, `versions`, `change-picture`, `crossing` | Pea stages by default (R15); a standing permission per product | S3 S5 | A |

## 6. Order of work

> The core is not designed, frozen and then consumed. Each subsystem is built against a real journey that can reshape it before other products migrate.

| id | Work | Contents | Proved by |
|---|---|---|---|
| W0 | Before anything | ADR 0037 rule 6 amended for decisions and their source documents (R23). A new ADR records shared decisions. ADR 0078 loses its claim that folder project storage was ruled out, and lands. Product stance line reworded (R24) and the SDK rule added (R22). Family ledger deferral lifted (R17). The two parked briefs revised: the product record brief takes the person key, recordable cells, published readings and J4; the Revit record brief takes `UniqueId` in every record, the SDK change tracker, the helper's not-committed result, the put-back rule, and before-values for declared writes brought forward because J2 needs them. | Owner sign-off |
| W1 | Crusade A: shared core | S1 to S6, built against five journeys. **J1 Ducts rulings:** a ruling recorded on one PC appears on another, survives a sync that renumbers, is flagged on the kept half of a split and offered for rebinding; includes one element in a linked model. Proves S2, S3. **J2 Fans:** Pea stages, a person accepts or rejects, an applied value is put back; a value someone else changed since is not overwritten. Proves S5, S6 and review state. **J3 report to Ducts:** the load report's reader publishes a reading, its rooms are mapped to Pe rooms, a person accepts a CFM from it (R16), Ducts reads that through shared assembly, and a revised report flags the CFM and leaves it unchanged. Proves S4. Needs the report reader (P7) and a thin room list with mapping (P5, R31) pulled into A. **J4 an outside Pod:** Hydronic (`examples/pods/hydronic`), written by someone outside the crusade with no host code for it. It declares a setting, a recordable per-element cell, one reading published and one consumed, and an apply command. Its control is a Pod that opens without Revit and stores nothing. Proves S1. **J5 a Sheet slice:** one real schedule; one type edit that reaches several rows; a grouped row with one read-only target changes nothing in the model; one paste across a parameter and a firm setting; making either draft stale stages nothing; one undo; and a partial apply: a parameter and a firm setting are staged together, the parameter applies and the file write fails, undo then removes the outstanding draft without reversing the committed parameter, and the receipt keeps both outcomes. Proves S5 and S6 on the hardest authoring case before other products move onto them. | Each journey driven in real Revit, on two machines where sharing is claimed |
| W2 | Crusade D: Open | The host computes the launch plan. Starts after the stop, sync and dialog slices of S6 land, because both edit the same launch code. Its cloud case waits on U5. | One workshared model opened as the sentence says; the cloud model when U5 is settled |
| W3 | Design track | Round 3 for Standards, Family Foundry and Sizing: one real case each, on the Linux workbench, during W1. A spec for Space as a capability. | Owner review of each round 3 |
| W4 | Crusade C: authoring | Sheet first (R14), then Standards, then Family Foundry. | Each product's first real case from the cleanroom review |
| W5 | Crusade B: engineering | Loads, Sizing, Fans, Rooms, Takeoffs, with Space inside Ducts. Runs beside W4. Sizing must need no additions to S1 to S6; that is the test of I5 and I7. | One real system from load report to written Revit |
| W6 | After | Captures design round; parameter tables and wood floor grille placed. |  |

## 7. Deferred on purpose, with the trigger that brings each back

| id |  |  |
|---|---|---|
| D1 | Hosted backend for decisions | Any condition in T2 |
| D2 | A marker parameter on elements for exact lineage through splits and copies | The Ducts pilot shows splits orphan rulings often enough that suggestions are not enough |
| D3 | Lineage capture in the SDK | D2 is tried and is not enough |
| D4 | A scheduler for incremental recalculation | A measured recalculation is too slow |
| D5 | A guarantee that a rehearsal on a copy still holds on the original. Rehearsing on a copy itself is built before Family Foundry (R41). | A product needs to apply a copy rehearsal unattended |
| D8 | Per-element staleness in the host | With D4 |
| D6 | Publishing the whole sync digest | Fingerprints in decisions prove too thin for rebinding |

## 8. Open

### For the owner

> Q1 to Q18 were answered on 2026-12-24 and are now R19 to R42. Still needed from the owner: a coworker's second Autodesk sign-in for 30 minutes (R25), an engineer's reading of `CFMSupplyActual` (R30), and approval of the crusade's stance table and plan (R26).

### Undesigned

| id |  |
|---|---|
| U2 | What splits mean per field: which decisions follow the kept half, both halves, or neither. |
| U3 | When and by whom snapshot files are written. |
| U5 | Cloud models: identity and sync state were observed on file-based centrals only. |

## 9. Not proven

- A real second Autodesk user. The other-user result in E5 was simulated.
- One machine offline for an hour, then catching up (R18).
- Two machines creating the same file name at once, and two different Google accounts.
- The project home with a real coworker (owed since 2026-11-11).
- Whether a linked element's `UniqueId` survives the architect re-issuing the link, or the link being removed and re-added. S2's linked key depends on it, so J1 reloads a revised link.
- Raw script transactions and two family-document writes (`ProcessFamily.cs:108`, `:147`) do not check their commit result. Settled by two independent reads: every shipping write through `OwnerBlobStore` does check it, and a rollback comes back as an error; what is missing is a refusal that names who holds Project Information.
- Any cleanroom prototype against live Revit.
- Drive on a second Windows PC as a first-time reader.

## 10. Phasing draft

> **Added after sign-off, and accepted by the owner on 2026-12-24.** Where this section and section 6 disagree, this section is the order of work. It is a paper plan drafted against draft 3 and main `4bc2d6fad` by a separate agent. Nothing in it was run and none of the six has reviewed it. Seat hours are Revit time on the one Windows PC and are judgment, anchored only on today's 29-minute identity drive.

### Where the phasing disagrees with section 6

| id | Finding | Checked | Proposed change |
|---|---|---|---|
| PC1 | J3 is missing a step. It accepts a CFM per room, but Ducts prices one CFM per terminal: `RoomFlows` is a map keyed by terminal node id, and nothing supplies it. How a terminal finds its room, and how a room with two terminals divides its CFM, is not designed. | Confirmed: `ts/products/ducts/domain/src/terminal-flows.ts:24` | Ruled provisionally as R32. |
| PC2 | The load report does carry supply airflow per room, in three values, but the typed `LoadReport` holds only Btu/h. | Confirmed: `extract-rhvac.ps1:210-214` reads `CFMSupplyCooling`, `CFMSupplyHeating`, `CFMSupplyActual`, `RegistersCalculated`; `loads/contract/src/report.ts:3-7` has none of them. No real report was opened. | S4-2 carries them as a named reading. The click proposes the third (R30). |
| PC3 | "Two PCs in real Revit" cannot be met: one PC has Revit, and a project home resolves only from a model open in Revit now, so the Mac cannot find it before S2-2. | First half is plain fact; second read by the agent in `file-homes.ts` | J1's gate becomes: Revit behaviour on two locals on one PC, plus file travel Windows to Mac over real Drive. A second Autodesk user stays owed and needs the owner or a coworker. |
| PC4 | Sheet needs J5, not J3 or J4. | Follows from the journeys | W4 starts when J5 passes, not when W1 ends. |
| PC5 | Sizing's round 3 cannot run during most of W1: it needs J3's reading and room mapping, and a firm engineer for the latent check. | Follows from R11 and R16 | W3 order: Family Foundry, Standards, Space spec, then Sizing. |
| PC6 | W5 hides an order: Sizing keys on Rooms' list. | Follows from R11 | Rooms before Sizing. |
| PC7 | S1 is both first and last: its kernel must land before S3 and S5, while J4 needs most other subsystems. | Follows from the journeys | S1 becomes five waves; the kernel leads and J4 closes W1. |
| PC8 | Eight required pieces have no W1 journey. See the table below. | Read against section 4 and J1 to J5 | R35. |

### Pieces with no W1 journey, and where the phasing puts each

| Piece | Recommendation |
|---|---|
| Receipts published at sync (A8) | Dropped from W1: receipts stay on the writing machine (R23). |
| The grid on a Page | Add a grid to J4. P14 promises it and J4's list omits it. |
| The person's own edits in Timeline | W4, with Sheet |
| The re-planning job | W4, with Standards |
| The source viewer | W4, Sheet's evidence wave |
| Snapshot files (U3) | Defer with a trigger: before any project reaches a few hundred decisions. A first read of 500 costs about 6 minutes on Windows and 11 on a Mac. |
| A Revit-parameter home for a Pod cell | The first Pod that needs it |
| The generated route list | S1-5, as cleanup |

### W1 as waves

| Wave | What a user gets | What it deletes | Proof | Revit seat |
|---|---|---|---|---|
| BASE | Nothing visible. The contracts every writer forks from: decision key (SubjectRef, port, link instance, set id, person key), decision file shape, reading handle with fields and units, edit metadata, the cell-kind contract (a kind owns its display, diff and shape; R41), the C# transaction helper's signature. |  |  | No |
| S1-1 | A changed or broken declaration never loses stored edits. A click in a Page is credited to the person. | Defaults replacing an invalid document; unvalidated routes; `page` as an author | Tighten a cell's domain, edit, undo, restart; the bytes survive | No |
| S2-1 | A Ducts ruling stays on its duct after a sync renumbers elements. | `elementId` and `elementId:connector` keys in Ducts | Two locals of one central; force the renumbering from E1 | Yes |
| S2-2 | Pe knows which decision set a model belongs to and asks once when a central moved or was copied. | Finding a project home only through an open model | Save As a central, open it, answer "copy"; the new set starts from the source's decisions and then diverges | Yes |
| S6-1 | A failed cell changes nothing. A half-failed family run says so. Scripts may write product records. | The script refusal in `HomeDoor`; blanket failure handling | Rows 1 to 4 of the Revit record brief | Yes |
| S6-4 | Stop never implies Sync. Sync shows what it will publish. Dismissing a dialog works, or the control is gone. Releases W2. | "Keep work" on force stop; the implied sync | Brief rows 5 and 6 | Yes |
| S4-2 | A load report opens as a named reading with fields and units. | The second `.r10` extraction path, if one reader can serve both | Two revisions of one report; rooms, loads and supply airflow match the file | No |
| S3-1 | Record a Ducts ruling, including one on a linked element. A teammate's machine shows who, what and why. **Main half of J1.** | The `Verdicts` map in the model store | Host A records; host B on another local shows it; the Mac reads the same file over Drive | Yes |
| S2-3 | After a split, Pe flags the kept half and offers to rebind. It never moves a ruling silently. **Finishes J1.** | Rulings that silently vanish | Split a ruled duct, accept, see it on the second host; reload a revised link | Yes |
| S3-3 | Two people who change the same ruling see both. A withdrawal is visible. Each teammate has a last-heard time. | Silent last-writer-wins | Two hosts, one folder, then Windows to Mac over Drive | No |
| S5-1 + S3-2 | Pea's Fans edits arrive as one reviewable group showing proposed-by and accepted-by. Apply's summary counts unreviewed Pea values. Each kind supplies its own display and diff, and a change inside a list shows as that row, not as the whole list. The shape kind waits for Takeoffs. | Pea's direct route to an applied value, unless permitted; whole-array comparison in Compare | Real Pea in Chromium: three changes, accept two, reject one, undo. One changed list row shows in both the review list and Compare | No |
| S5-2 | People, Pea and Pods edit through one path. A cell names what it writes, not its row. | Per-caller edit resolution; duplicate unit parsers | Type, paste and Pea-edit one measured cell | No |
| S6-2 | Operations and scripts report the same facts: ids, failures, what was kept, model state before and after. The SDK change tracker captures `UniqueId` before a change, because Revit reports only numeric ids for deleted elements (R22); its cost is measured on a large model. | Counts-only receipts; raw transaction sites in product libraries | Brief rows 7 and 8 | Yes |
| S6-3 | An applied Fans value can be put back, unless someone changed it since. Only the machine that wrote it holds the receipt (R23), so a teammate elsewhere is told that instead of shown a dead control. **J2.** | Before-values held only as display text | Stage, accept, write, change one by hand, put back; the hand-changed one is shown and not overwritten | Yes |
| S5-3 | One real schedule edited safely, including a mixed paste and a partial apply. **J5.** | Row-addressed schedule edits | J5 as section 6 states it | Yes |
| S4-1 | No visible change: Fans and Duct systems price from one shared input path. | Ducts' own input assembly | Retained captures priced before and after, every difference explained | No |
| S4-3 | Match report rooms to Pe rooms and accept a room's CFM with one click (R16). Shape is provisional (R31). | The hard-coded null that blocks Rooms sync | Match, accept, see the decision name its report; a second host can open that report | Short |
| S4-4 | Ducts uses the accepted CFM. A revised report flags it and leaves it unchanged. **J3.** Shape is provisional (R32). | Any Ducts-only needs-review check | J3 end to end | Yes |
| S1-2 | Any setting in any tier is edited, staged and undone the same way. | `settingOwners` lookups | Change a firm friction limit and undo it | No |
| S1-3 | A Pod author declares cells and gets drafts, undo and settings. | Frozen catalog route list; Hydronic's use of `pe.state` | A person and Pea each choose a diameter in Hydronic; the person undoes only their own | No |
| S1-4 | A Pod with no host code declares a setting, a recordable cell, one published and one consumed reading, and an apply command. **J4.** | The Page's raw Revit read path | J4 on Hydronic, written from the author docs by an agent outside the crusade, not by extending S1-3's port. A recorded native read replays at a History point. Control: a Pod that opens without Revit and stores nothing | Yes |
| S1-5 | The other three example Pods work the new way. | `pe.state`, `PageState`, its three routes | One drive of each moved Pod | Yes |

**Longest chain:** BASE, S1-1, S3-1, S4-1, S1-4, S1-5. Six steps, tied with the chain through S1-2 and S1-3 and the one through S5-1 and S5-2. S2, S3 and S4 all edit the same Ducts files, so that stretch is one lane and more agents do not shorten it.

### Lanes: one writer at a time in each, seven at once at most

| Lane | Files | Order |
|---|---|---|
| Ducts | `ts/products/ducts`, `DuctApplier.cs` | S2-1, S3-1, S4-1, S4-4, with S2-3 beside S4-1 |
| Work journal | `host-core/src/journal`, `identity.ts`, `route-workspace.ts` | S1-1, S5-1 with S3-2, S5-2, S5-3 |
| Pods and settings | `pod-index.ts`, `pages/pe.js`, settings | S1-2, S1-3, S1-4, S1-5 |
| Revit writes | `Pe.Revit*`, `OpRunner.cs`, receipts | S6-1, S6-2, S6-3 |
| Model and decisions | `ProjectHomeOps.cs`, `file-homes.ts`, the new decision store | S2-2, S3-1's store, S3-3 |
| Loads and Rooms | `Pe.Shared.Rhvac`, `ts/products/rooms`, `ts/products/loads` | S4-2, S4-3 |
| Session control | `instances-actions.ts`, `lifecycle.tsx` | S6-4, then W2 |

### What is still open, and what it blocks

| Open item | Blocks | What the work assumes until it is settled |
|---|---|---|
| U2 splits per field | S2-3 beyond Ducts joins and caps | J1 covers those two kinds only |
| U3 snapshot bundles | Nothing in W1 | Deferred with the trigger in R35 |
| U5 cloud models | S2-2 and S3-1 on cloud; W2's cloud case | W1 claims file-based centrals only |
| An engineer's reading of `CFMSupplyActual` | Nothing; R30 is provisional | The proposal shows all three values |
| A second Autodesk sign-in | Two authors in J1 | One sign-in on two locals |

### Revit seat time

| Session | After | Contents | Hours |
|---|---|---|---|
| A | S6-1, S6-4, S2-1, S2-2 | Failed cell, duplicate row, connected resize, stop and sync, renumbering sync, Save As copy | 4 |
| B | S3-1, S6-2 | J1 without the split; linked element; the Mac reading over Drive; kill Revit between commit and receipt | 3 |
| C | S2-3, S6-3, S5-3 | J1's split and link reload, J2, J5 | 5 |
| D | S4-4, S1-5 | J3, J4, the three other Pods | 4 |
| Reserve |  | Fixes and repeats | 5 |
| W1 total |  |  | 21 |
| W2 |  | Attached to session B or C | 2 |
| W3 |  | One capture session | 1.5 |
| W4 |  | Sheet 4, Standards 4, copy rehearsal 2, Family Foundry 5 | 15 |
| W5 |  | Rooms 1, Fans 2, Sizing 4, Takeoffs and Compare 2, Space 2 | 11 |
| Program |  |  | About 50 |

Reading an `.r10` needs this Windows PC (32-bit Jet) but not Revit. J3, J5 and W5 need a real project copy; everything else uses synthetic centrals in Revit 2026.

### First week, if only W1 is authorised

Needs first: W0, and two local-only refs made reachable from the workbench (`adr/one-product-record` and `refs/muse/editable-settings-grid` are not on origin).

| Day | Linux workbench | Windows PC |
|---|---|---|
| 1 | Land BASE. Write the J1 drive against current main and watch it fail. |  |
| 1 to 3 | S1-1, S2-1, S2-2, S6-1, S6-4, S4-2 in parallel | Read two report revisions, no Revit |
| 3 | Start S6-2 and S5-1 | Session A |
| 3 to 5 | S3-1, S1-2 |  |
| 5 | Fixes | Session B |

**Visible on day 5:** an "ignore this join" ruling recorded in Duct systems appears under a second host with its author and reason; it stays on the right duct after a sync that renumbers; saving the central under a new name asks moved or copy; a schedule cell whose target must fail changes nothing and says why; stopping a Revit with unsynchronised work names the model and does not sync it; the Mac reads the same decision file. **Not yet:** split suggestions, Pea staging in Fans, room airflow, the Sheet slice, Pod changes. The day plan is a target, not a measured pace.

### W2 to W5 as waves

| Wave | What a user gets | Drive | Needs |
|---|---|---|---|
| O-1 | The host states what opening will do and does exactly that. | One workshared model opened detached, then closed as the sentence said | S6-4 |
| O-2 | The same for cloud models. | One cloud model | U5 |
| Sheet-1 | The Schedules route returns on the J5 slice, with the full grid. | One real mechanical schedule: edit, apply, read back, undo | J5 |
| Sheet-2 | A value keeps the PDF crop it came from. | One PDF read reviewed beside the sheet | S3-1, Q4, Q9 |
| Standards-1 | A standard updates a schedule in place. | One standard on two real models | Sheet-1, round 3 |
| Standards-2 | A project adopts or exempts with a reason a teammate sees; the re-planning job arrives. | One exemption seen by a second host | Standards-1, Q5 |
| Rehearsal | Try a change on a copy and get its result as evidence labelled as from the copy. It counts for the original only after the affected set and the relevant scope are rechecked there (D5 stands). | Rehearse a type edit on a detached copy; place one more element of that type in the original; apply: the extra element is reported, not silently covered | S6-2, R41 |
| Family-1 | Open a real family; click a part to see what drives it. | A family that is not one of the two samples | Round 3 |
| Family-2 | Save and load it with connectors wired and citations kept. | The same family, open to loaded | Family-1, Rehearsal, Q6 |
| Rooms | The full room list on shared decisions. | Match, record, revise, see the flag, on a whole house | J3 |
| Loads | Calculated loads where the tables are installed, marked apart from imported ones. | One house calculated and imported, side by side | J3, Q14 |
| Fans | The rest of Fans on the shared path. | One fan system, staged to written | J2 |
| Sizing | Choose equipment against the load and see it go stale. | One real system from load report to written Revit, with no additions to S1 to S6 | Rooms, Sheet-1's grid, round 3 |
| Takeoffs, Compare | Stable keys; report comparison on shared decisions. Placeholder: Takeoffs is not reviewed. | One takeoff and one report comparison | Rooms |
| Space in Ducts | Ask for routes, steer one, record the choice. | One real duct run | J3, the Space spec |

### Not checked by the phasing

- Whether the Linux workbench can compile the Revit C# projects. If not, S6-1, S6-2, S6-4 and S2-2 need Windows build time, though not the seat.
- Whether the cleanroom prototype branches on origin contain the real names their fixtures show. The repo is public: check before any round 3 reuses them.
- Both hosts on the Windows PC share one Autodesk sign-in, so J1 cannot show two authors without the owner or a coworker.
- Whether the SDK can discard unsynced changes on open, and cloud download through SDK beta.256 driven live.
- The "three unit parsers" S5 names and the 1,800 lines S4 replaces were not found by the agent.
