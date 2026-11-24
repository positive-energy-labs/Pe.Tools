# shell crusade map

DRAFT, 2026-11-22. The owner has not yet agreed this plan, and no writer launches until they do. The plan check is done: five read-only readers, one per slice group, checked its claims against main at cfd4b8c5 and supplied each slice's file set, in `Pe.Tools/.artifacts/runs/shell-crusade-20261122/plan-check/`. Questions for the owner are in that run's `OWNER-QUEUE.md`. The rulings this plan rests on are in [LEDGER.md](LEDGER.md), under Decided.

**Aim.** Rebuild the app shell as one deep module with TLA+ models at its heart. The owner's bar is "fullstack perfection, nothing half integrated or with stupid adapters", and "nothing about the way our current code is should be kept". A protoui pivot of the frame should cost 1 or 2 files inside the frame folder.

## Nouns and invariants

| Noun | Meaning | Invariant |
|---|---|---|
| Basis | `(incarnation, epoch, rev)` for one domain | Law 1: it ratchets monotonically. Failure is a variant the ratchet cannot drop. |
| Reading | One host domain's published value | It carries its own Basis plus the full per-domain Basis vector, minted from one host snapshot. A new incarnation or epoch opens with a full cut (Ruling 1). |
| Cut | One reading per domain, closed componentwise: each reading's vector names its own Basis exactly, and for every other domain a Basis no newer than the reading the cut holds for that domain (`vector[k] <= held[k].basis`, `ShellReadings.tla:151`). Unchanged domains keep their Basis, so they need not republish. Requiring the readings' vectors to be literally equal would force a republish of every domain on every change. | The browser displays only closed cuts. It shows the newest closed cut among the buffered readings, and otherwise the last closed cut, marked stale. |
| Act | A browser request to change host state | It carries the Basis of every domain it read. The host refuses the act if any of those Bases moved (Ruling 1). |
| Obligation | Anything that must settle: a run, an act, a pending field | Law 2: it settles exactly once, covering throw, rejection, hang and retirement. |
| Notice | Something a person or Pea may need to know | Law 3: it is derived from state and never stored separately. Set-aside state is recorded once; showing it to a person is a per-surface choice, and the default is to show nothing. |
| DocumentKey | The one name for a document | An open lifetime is a Basis fence, never an address. URLs carry the key and never a session or openId. |
| Place | A host-owned, per-document memory of a route's fields | It is keyed by `DocumentKey`. Fields dropped when the owner changes are parked here and come back when the roster admits them again. |
| Entry | One history entry | It owns its fields exactly. The Place is read only when an entry is created or claimed, never on Back or Forward. |
| Work | Editable, staged changes | It is keyed by (Place, DocumentKey). A Save As re-keys Work and the fields in one atomic act. |
| Slot | A kernel-owned region a route fills | There are four kinds: pane body, picture, sheet and overlay. Frames arrange slots and never interpret them. |
| Contribution | A route's or tool's typed declaration of what it adds | It is colocated with its owner and has an owned registration lifetime. There are no context keys and no `when` clauses. |

**The construction law** (every r5 breaker reached it independently; `.artifacts/runs/shell-muse/SYNTHESIS.md`). An invariant holds only as variant structure inside one value, or behind a sole token-checked constructor that copies its input. It does not hold when it rests on a brand, a comment, two fields that must agree, a fence value the caller supplies, an aliased input, a retained view, or an unversioned id.

**The proof law** (Ruling 2 and the state budget). Every slice that has ordering or concurrency carries four things:
- a small TLA+ model;
- red mutants, each killed by its target invariant;
- a cold false-green read that includes a state audit;
- trace hooks into the real code.

Each model finishes its default scope in a few minutes. Pure data gets types and property tests instead.

**The loop** (root, 2026-11-23; reopenable). This run tests TLA+ as a way to drive the work, so it measures it.
1. A slice's first commit is its model under `ts/tools/kernel-tla/models/`, with one red mutant per invariant, each mutant cfg naming its target. `pnpm tla check <Model> --mutants` is green before any production line is written.
2. At that commit the implementor launches the cold false-green read, on a provider other than the writer's, while the writer codes. The read includes the state audit.
3. The code emits trace events through the S1 trace port. Before S1 lands, a slice records its trace at the seam it owns, and S1's port replaces that call site.
4. A trace from a real run (a test, a browser drive or a Revit drive) replays through the model's trace spec, and a replay that the model rejects is a defect in the code or in the model, and the writer says which.
5. Every TLC run is logged (`PE_TLA_LOG=<run dir>/tla-runs.jsonl`). Every backlog line names what caught it: `model`, `mutant`, `trace`, `test`, `drive` or `review`. A wave report gives the minutes spent on modelling and the defects each catcher found.

## The identity contract (wave 0)

Written by the root, 2026-11-23, from two sealed drafts (Neon from the SDK side, Muse from the consumer side), in `Pe.Tools/.artifacts/runs/shell-crusade-20261122/identity/`. Both drafts reached the same split independently. Both models pass, and every mutant dies by its target invariant. S2-sdk and S2 build against this text, and a change to it goes through the root.

**The key.** `DocumentKey` is one opaque string minted by the SDK. TypeScript never parses or derives it: its codec is the identity, it goes into a URL with one `encodeURIComponent`, and two keys are equal only when the strings are equal. The SDK mints it as:

| Document | `DocumentKey` |
|---|---|
| cloud | `{kind}:cloud:{region}:{projectGuid}:{modelGuid}`, region lowercased |
| any saved file: central, workshared local, plain project, saved family | `{kind}:file:{canon(PathName)}`, where `canon` is the full path with forward slashes, lowercased, and no trailing slash |
| unsaved, or freshly detached | `{kind}:unsaved:{draftId}`, a fresh UUID that is never the openId and holds no title |

`kind` is `project` or `family`. Two locals of one central differ by their own `PathName`. The central path is metadata (`centralPath`) and never part of the key. An unsaved key dies with its document. It still owns Work and parked fields, because a detached model is where Pea does disposable work (LEDGER, 2026-11-22).

**The fence.** `OpenFence = (incarnationId, openId, keyEpoch)`. `keyEpoch` is 0 at admission and goes up by 1 on each in-place key change (Save As). A fence goes on every act that mutates or needs one exact lifetime. A fence never goes into a URL, a Place, a Work key, a tab or a mention. A read carries the key only.

The host resolves the key against the current closed cut:
- no open instance: refused as `document-closed`;
- more than one: refused as `ambiguous`, never first-match;
- one, but the fence differs in incarnation, openId, keyEpoch or key: refused as `stale-fence`, on the Revit thread before any effect.

A reopen mints a new openId with `keyEpoch` 0, so every earlier fence is refused, but every address still works.

**Lineage.** Every re-key emits one SDK-minted `DocumentLineageEvent(lineageId, seq, incarnationId, kind: save-as|detach|clone, fromKey, toKey, fromFence, toFence)`, ordered by `(incarnationId, seq)` and deduplicated by `lineageId`. A clone's temporary staging saves are folded into one event.

The rule is that state follows the open lifetime. A Save As keeps the lifetime and changes the key, so the host moves everything keyed by `fromKey` to `toKey` once, in one transaction: Work, parked fields, Places tabs and thread-head targets. A detach or a clone makes a new lifetime, so the new key starts empty, and the source's state stays under the source key. If the source closes, its state comes back when it reopens. The host moves state only for `save-as`; for the other two kinds, the event is provenance only. The host applies a lineage event in the same commit that ingests the roster snapshot carrying it, so no cut ever shows `toKey` in the roster before its move is done, and no act on `toKey` is admitted in between (root, 2026-11-23, from backlog L16: an act on `toKey` landing between the re-key and the move was wiped by the move). A field the new roster rejects is held pending under `toKey`. Sent mentions and receipts never move. A mention resolves through lineage when it is read.

(Owner, 2026-11-23: "do the occam choice, either way i could imagine argueing for." Plainly: one rule, with no `sourceClosed` case.)

**OpAttempt.** An attempt digests the caller's immutable `(opKey, targetDocumentKey, canonicalPayload)` and never re-derives the key from the live openId. A retry of the same request on the same `(incarnation, openId)` replays, including after an in-place Save As. A retry on an ended lifetime answers `Ended` with the save evidence. A changed intent answers `Conflict`.

**Wire.**
```
C#  record struct DocumentKey(string Value)
C#  record OpenFence(string IncarnationId, string OpenId, int KeyEpoch)
C#  record DocumentActTarget(DocumentKey Key, OpenFence Fence)
C#  record DocumentLineageEvent(string LineageId, long Seq, string IncarnationId, string Kind, DocumentKey FromKey, DocumentKey ToKey, OpenFence? FromFence, OpenFence? ToFence)
TS  type DocumentKey = string & { readonly [documentKeyBrand]: true }
TS  type OpenFence = { incarnationId: string; openId: string; keyEpoch: number }
TS  type DocumentActTarget = { key: DocumentKey; fence: OpenFence }
TS  type DocumentLineageEvent (fields as the C# record)
```
The live roster row is `LiveDocument { key, fence, kind, persistence: cloud|local-workshared|local|unsaved, title, path, centralPath, window, isActive, isModified, changeRevision }`.

**Defects the SDK draft found in the current SDK** (branch `fix/fnd01-document-observation`, `1995fe4`), which S2-sdk fixes:
- Workshared documents key by the central path (`DocumentKey.cs:32,63-64`), and `Find` takes the first match (`DocumentTracker.cs:178`).
- The unsaved key embeds the openId (`TrackedDocument.cs:80`).
- The cloud key omits the region (`DocumentKey.cs:30`).
- `OpAttempt` re-derives the key from the live openId, so a retry after Save As answers `Conflict` (`OpAttempt.cs:157,247`).
- Wrapper equality compares keys (`BridgeApplication.cs:839` and others). It should compare native documents.

**Witnesses that only a controlled Revit drive can prove** (S2-sdk; owner, 2026-11-23: "revit proof is encouraged everywhere possible"):
1. two locals of one central, open at once;
2. a detached open beside its connected local;
3. a detach from the Revit UI;
4. a Save As, then a stale-fence refusal and an `OpAttempt` replay;
5. a stripped clone that emits exactly one event;
6. a cloud key across a cold restart, which needs a cloud fixture and may be Owed;
7. a same-file reopen, and `EditFamily` followed by Save As.

The mapped-drive versus UNC alias of one file is UNPROVEN, a named residual.

## Ordered deletable slices

The order is Ruling 3's, with two additions: the router spike S0, and document identity S2 (split into an SDK half and a Pe.Tools half), which every later key depends on.

| # | Slice | What it builds | Falsifier, and the paths it observes | Blocked by |
|---|---|---|---|---|
| S0 | Router entry-token spike | A kernel-owned port that mints a token per history entry: new on every push, including a push to the same URL, and stable across replace, reload, Back and Forward. Today the code reads `__TSR_key` (`shell/typed-place-boundary.tsx:20`) and falls back to a counter (`shell/typed-place.ts:54`). This is the admission shape's kill criterion.<br>Plan check D FALSIFIED the stock key, by reading the installed source (History 1.162.1, Router Core 1.171.26):<br>• replace mints a new key;<br>• the router skips a commit when the URL and state match;<br>• two queued pushes can coalesce into one native entry.<br>Port: one decorated browser history injected at router construction (`router.tsx:37`) that carries an app token in native history state. The token is minted on an explicit push and preserved on replace, and it is recovered from that state on reload and traversal. It passes through every write, including the raw pairing cleanup (`machine/devices.tsx:323`). An unstamped entry is claimed when it is first reached. Besides its id, the token carries a `claimed` bit and per-field provenance: the last value the entry held from the family of its claim key. This comes from admission round 3 (`address-targeting/RESULTS3.md`). Without provenance, an entry that landed bare could pick up a stranger entry's parked field at a later retarget. A first claim may seed from the Place, and after that a restore uses the entry's own lineage only. Estimate: 90–150 lines, `+`. | A real browser test of: a push to the same href, two pushes in a row, replace and reload on each side of Back and Forward, a truncated branch, and a rejected navigation. The test asserts the native stack and the token, not the URL or the TanStack key. `shell/router-entry-history.ts` (new), `router.tsx`, `shell/typed-place-boundary.tsx` | none. It does not collide with S2, which keeps the target codec. |
| S1 | Laws as `@pe/runtime` primitives | `Basis` with its ratchet and failure variant, `settleOnce`, and a derived-notice primitive. Law 3 gets its own model, because today it is only an inline `Notices` in the composition model. Plan check A found nine independent ordering mechanisms in the shell. The History rail has no newest-wins ratchet at all: concurrent refreshes apply in completion order (`shell/history-rail.tsx:78`). The Work completion path can strand its observers on rejection (`shell/work-door-observation.ts:7`). S1 ships the primitives and their first call sites; S3 and S4 remove the remaining producers. Estimate: 250–450 lines, `+` at first. | The existing KernelBasis and KernelObligation models plus a new Law 3 model, with trace hooks. Tests for out-of-order arrival including failure, and for exactly one terminal per obligation across throw, reject, timeout and retire. `ts/packages/runtime/src/`, `ts/tools/kernel-tla/` | none |
| S2-sdk | Document identity, SDK side | A slice of this crusade, in the pe-revit SDK repo, led by its own implementor (owner, 2026-11-22: "full shape all in same crusade"). Before either side writes code, the root writes the identity contract into this map: the key, the lineage and the lifetime fence. Both S2 halves build against that contract at the same time. Pe.Tools adopts an early local-feed beta (`pe-revit sdk adopt`, docs/BUILD.md:153) and re-adopts as the SDK refines. Adoption is machine-wide, so the root coordinates each adoption. The slice publishes one canonical key with explicit lineage and an exact lifetime fence. Witnesses: two locals of one central, Save As, detach, reopen and cold restart, including `OpAttempt` replay. It closes the SDK's Owed line (`Pe.Revit.Sdk/docs/features/session/LEDGER.md:199`). The SDK model starts here. Estimate: 200–450 lines, `+`. | The SDK model of `DocumentKey`, opens and `OpAttempt`, plus a controlled drive with two locals of one central. Native selection between two locals is UNPROVEN. `Pe.Revit.Sdk/source/Pe.Revit.Loader/Documents/` | none |
| S2 | Document identity, Pe.Tools side | `DocumentKey` is the only address. `?target` and every other address keep only the key: URLs, Work keys (`agent-contracts/src/route-state.ts:138`), mentions and tab bindings. An openId survives only as an exact execution fence for an act, never as an address, and a reopen needs a new fence. A key that matches more than one open lifetime binds only through an unambiguous roster; otherwise the act is refused. Estimate: 350–650 lines, `-`. | A URL round trip with a single canonical key, plus a wrong-lifetime refusal through a Save As or a same-central collision. `ts/packages/agent-contracts/src/target.ts`, `ts/apps/web/src/route/target-codec.ts`, `ts/apps/web/src/route/address-transport.ts`, and the callers census in `plan-check/A-laws-identity.md` | The identity contract written in the map. The S2-sdk beta must be adopted before S2 lands, but not before it starts. |
| S3 | Host-owned shared state | Plan check B corrected two of the map's claims:<br>• The host already persists the Places tab list (`apps/host/src/places.ts:8`). What is new is revisioned field memory keyed by `DocumentKey`.<br>• Thread target heads already live in the host and check an expected revision (`apps/host/src/harness/threads.ts:908`). What is new is the shared association with the selected conversation, which today comes from the URL.<br>Notice disposition does move: today acknowledgment and snooze live in browser local storage (`machine/notice-policy.ts:86`).<br>The slice builds one host commit boundary that captures the domain values and their full Basis vector together. Closure is componentwise, so unchanged domains do not republish. It also builds an act roster, where each act declares the domains it reads and the host checks them at commit, plus a dispatch fence for native effects, and a resync rule.<br>I13 adds structured identity at both hold sites. The drifts, all PROVEN in source, are fixed as separate landings:<br>• D1/D3: cancel can modify a terminal row, and append can turn a torn tail into interior corruption.<br>• D4: reconnect can reset the bridge epoch.<br>• D7: a rendered-ack mismatch leaves the command pending.<br>• D8: Save As moves Work in two writes; S3 makes it one atomic move, which S5 extends to parked fields.<br>Estimate: 800–1,300 lines, `+` (net +350–750). | The F6 model (`shell-f6/muse`, `neon` and `cold/churn`) refined to the real streams, with trace hooks. One witness per drift. The file set is in `plan-check/B-host-state.md`. | S1, S2 (S2's key feeds the Place and Work keys). The drift landings are blocked by nothing. |
| S4 | The shell kernel (K7) | K6b's surface with F1–F5 and F7–F10, with F10 re-keyed to `DocumentKey`. Handles are split by role, the module mints every fence, constructors are sealed, views are versioned, there are four slot kinds, `resolveTarget`/`solve`/`computeChrome` are never exported, and undo is bound and single-use.<br>S4 also lands the first production FrameHandle, the versioned read and slot consumption, so F1, F5, F7 and F8 land together. F10 is scoped to the shell's ownership of Work only; persisted Work identity and re-key belong to S3 and S5.<br>S4 deletes four whole files, 833 lines today: `workbench/tabs.ts`, `workbench/places.ts`, `workbench/route-retention.tsx` and `dock-layout.ts`.<br>It keeps:<br>• the route runtime, transcript and draft services, settings, pairing, the receipt card, the atom registry and the device gate;<br>• the production behaviors the example frame lacks: the receipt-only card, device access, the real Pea transcript and draft, and the goal body.<br>The Pea pane is one opaque slot body. S4 does not look inside it and builds nothing on `useWorkbench()`. The Pea seam is the next crusade (LEDGER, Owed).<br>Estimate: 1,200–1,800 lines, `-`. | Production K7 breakers, `KernelComposition` refined to K7, and a route drive. The file set is in `plan-check/C-shell-kernel.md`. | S3. S4 and S5 land on one tip (see the waves). |
| S5 | Admission | TRANSITION: one retarget step partitions the fields by the minted (entry, DocumentKey) pair, refining `KernelAdmission.tla`. Save As re-keys fields and Work atomically. Lawful loss: a field with no document that the roster rejects is dropped silently. It replaces 20 field-survival policy clusters, which plan check D PROVEN by count, across the mount and its neighbours. Today the mount corrects fields without parking them (`typed-mount.ts:269–347`), the Place clears its memory and URL fields (`typed-place.ts:114–123`), and Work carries separately (`route-workspace.ts:1463`). It also needs a durable re-key transaction, extending S3's atomic Work move, that projects the new key when an inactive entry is reached. Estimate: 350–550 lines, `+`. | `TransitionAdmission.tla`, at round 4. The cold4 read (`address-targeting/cold4/REVIEW.md`) PROVED the core safety, the deciders, the stale-epoch gating, and that an entry gains no field outside its own lineage or its single first-claim seed. It left three items for S5's writer to clear in this refinement, not in another consultant round:<br>• the `traversal_restore` mutant dies only in the probe, so move `TraversedNoGainClaimed` into the Transition monitor's suite;<br>• the forward-stack truncation in `Picker` and `Link` parks through `SavedPlan` without updating the `pLaterA`/`fLaterA` order bits (`TransitionAdmission.tla:126`, `:138`), so fix it or prove it harmless;<br>• delete the dead `fLaterA`. Its default scope is one history entry, checked exhaustively in seconds; the two-entry run is a bounded, optional check (owner, 2026-11-22). It is refined to cover unstamped entries, entry creation under router dedup, and the re-key of a historical entry. Also the six address cases, in the Rooms and Fans journeys. Paths: `ts/apps/web/src/shell/` (the mount, the Place and the picker), tab restoration, and the Work paths in `runtime/src/route-workspace.ts` and `apps/host/src/route-document-store.ts`. | S0, S3's Work transaction, S4, S2-sdk's re-key evidence, cold2 |
| S6 | Typed contributions | RouteContribution, RoutePublication and BandAction, after `vscode-map.md`: colocated declarations, typed pane inputs and owned registration lifetimes. Plan check E PROVEN three lifetime defects:<br>• builtins discard their withdrawal callbacks (`route/builtin-routes.tsx:7`);<br>• direct eager lookups bypass withdrawal;<br>• pane header refs keep detached nodes alive (`shell/pane-actions.tsx:15`).<br>Portals and options also have independent publishers. Everything is disposed through one lease, and retiring a lease collapses recursively: child slot declarations, portal and option publishers, and pane-header refs all go on the same axis.<br>The model's states come from Cordis's fiber states (pending, loading, active, failed, unloading, disposed), mapped onto our lease and settle-once. The question the model must settle: can a new lease become active while the old one is still unloading?<br>For posterity (owner, 2026-11-22: "make our future work easy"), the contribution contract must be something a decoder at a boundary could produce: no ambient kernel access, explicit role handles only, and every effect owned by a lease. A Pod can then be admitted later through the same lease, with no second contract. Estimate: 400–650 lines, `-`. | Acquire, publish, dispatch, replace and retire have an ordering, so under Ruling 2 they get a model: a contribution-lifecycle model, or an extension of S4's refinement. Tests cover stale action refs, replacement and late cleanup, as well as initial disposal. The file set is in `plan-check/E-contributions-frames.md`. | S4. Slot kinds are frozen first (see the owner queue). |
| S7 | Frames that only arrange slots | SplitPose, FrameHandle, VersionedFrameView, RootAdapter and FrameVariant. A frame variant costs 1 or 2 files in the frame folder, and it works under Window Controls Overlay and in a plain tab. Plan check E FALSIFIED the claim that the layout solve is pure data: only tree reduction is pure, while fit, fold and reopen read measured geometry and the rendered DOM (`kit/.../pane-resize.tsx:498`). S7 therefore splits it into a pure solve over measured inputs, plus one named measurement adapter. The pose is keyed by the admitted Place or entry, and saved widths and folds are reset at the cutover. A Desk-like pivot touches 11 files today. A protoui round 3 then runs on the kernel. Estimate: 750–1,150 lines, `+` (it adds a baseline and a proof variant). | Property tests of the pure solve. A gate on the diff after extraction: one frame variant in at most 2 files. A drive under Window Controls Overlay and in a plain tab, at compact and normal widths, checking caption clearance, pane reopen, focus and retained actions. The file set is in `plan-check/E-contributions-frames.md`. | S6, and S5's identity |
| S-noask | Delete the question tool | The owner ruled it, 2026-11-22 (LEDGER). It disables the question tool on every harness adapter, or refuses it where a harness can't disable it. It deletes the `answer` path, the question form (`workbench/question-form.tsx`), the pending-ask UI, and the request events and their prompt context. A blocked run ends with a reason and yields one derived notice. Tool-permission requests are checked separately, not deleted by accident. | A harness run whose model would have asked: the run ends with a reason and a notice, and no request event exists. A grep census finds no consumer of the answer path. | none |

### Waves and timing

The plan check is done (all five groups, `Pe.Tools/.artifacts/runs/shell-crusade-20261122/plan-check/`).
- Hours are first guesses at about 400 added lines per writer-hour, the heady-writer rate.
- Each slice's box is twice its hours.
- Every estimate is UNPROVEN until its slice is cut against the real ports.

```
Wave: 0 W0-tla (the one model home and the `pnpm tla` loop), W0-key (the identity contract, two sealed drafts, written into this map by the root)
Wave-Status: 0 CLOSED
Wave-Status: 1 CLOSED
Wave-Status: 2 CLOSED
Wave-Status: 3 CLOSED (2026-11-23 12:45 at a7d2acdc; J1, J2 and J3 PROVEN live; S4+S5 took 3.25h against 6h, a wall ratio of 0.54; production was +1,015 net against a planned net deletion, so the size estimate is FALSIFIED; the 16 regressions found at 0fec62ac were all stale fixtures or oracles left by slices that merged on focused checks only; report in the run directory under wave/3.md)
Wave-Status: 4 CLOSED (2026-11-23 15:30; S7 merged at 221277ff and its fixes through 17022d33; J4 PROVEN at 17022d33 in a plain tab and the installed app window, cold included; writer time ratio 0.54; production net +538 against 750-1,150 moved lines; report in the run directory under wave/4.md)
Wave-Status: 5 CLOSED (2026-11-23 16:45; kernel purge merged at eabf3a09, main 6b3d91b8 contains it; J1 and J2 PROVEN on e7e0694e; about 1.2h active against a 90-minute box; wave net -200 lines, run net +4,111; the census showed a net-neutral run unreachable without deleting model-witnessed kernel, so PURGE-9 is about 90% PROVEN; retired mutant UnversionedDrawer was EQUIVALENT and the purger accepted it; promotion had 10 suite-red files, of which 2 reproduce alone and both are owned, and 8 are red only under load and go to L7; report in the run directory under wave/5.md)
Wave-Status: 6 CLOSED (2026-11-24 00:45; frame-chrome seams S7b d3a3ce8a through 4938d047, corner reopen cbd990e5, nested-corner solver fix S7c 51aa84e7 and 0e20f0ef; landed on main at 8f12e8a3 with the Family Foundry merge c9e6871f; J4b PROVEN on both frames at 620, 700, 800 and 1280 in a tab and the installed app window, with the two-document retarget; J3 PROVEN on 5b139629; suite met the gate with only the owed recorded-Fans red; S7b ran about 5.5h against a 3h box, and S7c 1h of 2h; the window-popup fix 9f957cd1 rode along; report in the run directory under wave/6.md)
Wave: 1 S0, S1, S2-sdk, S2, S3-drifts (D1/D3, D4, D7, D8, I13, fork authority), S-noask   blocked by: W0-tla merged (S-noask and S2-sdk by nothing)
Wave: 2 S3            blocked by: S1, and S2's first commit (the key type and codec, no consumers)
Wave: 3 S4 + S5 on one tip, then S6   blocked by: S3, S0
Wave: 4 S7            blocked by: S6, S5; Opus only, after the Claude reset
```

Rephased by the root, 2026-11-23 (reopenable):
- W0-tla is new. The proof law gates every slice, but the suite lived on an unmerged branch (`exp/kernel-tla-trace-validation`), the admission models in a gitignored folder, and the F6 model in another worktree. Its trace hooks into `ts/apps` and `ts/packages` are not landed, because they observe code this crusade deletes.
- S3 waits on S2's key type, not on all of S2. That takes S2's 1.5 hours off the critical path.
- Every slice's first commit is its model and its red mutants. The cold false-green read starts at that commit, in parallel with the code, so the read is off the critical path.
- Trace hooks live in the S1 primitives: `Basis`, `settleOnce` and the derived notice emit through one runtime trace port, so later slices built on them are traced without per-site hooks.
- S0 gets a model too, because it has ordering. It is the cheapest slice, so it pilots the model-first loop.

The critical path is W0-tla → S1 → S3 → S4 + S5 → S6 → S7. The SDK slice runs alongside S2. Its only ordering point is the adoption before S2 lands.

```
Estimate: shell/s0-entry-token     0.5h  90-150L    +
Estimate: shell/s1-laws            1h    250-450L   +
Estimate: sdk/s2-document-key      1h    200-450L   +
Estimate: shell/s2-document-key    1.5h  350-650L   -
Estimate: shell/s3-host-state      3h    800-1300L  +
Estimate: shell/s4-kernel          4h    1200-1800L -   (replan 2026-11-23, purge-census-1.md: shell/s4-kernel@985f4016 holds 0 unmerged deltas — already landed in 196871d5 and retired; S4+S5 is +1324L now, and a W3 purge pass deleting PURGE-1..7 removes ~1030-1300L to leave S4+S5 net ~+25 to +295L, keeping ~1750L route runtime in typed-mount.ts and ~550L frame/chrome in typed-shell.tsx for S7)
Estimate: shell/s5-admission       2h    350-550L   +
Estimate: shell/s6-contributions   1.5h  400-650L   -
Estimate: shell/s7-frames          2.5h  750-1150L  +
Estimate: shell/s-noask            0.5h  UNPROVEN   -   (no plan check yet; the question form alone is 386 lines)
```

Wave 1 measured (`wave/1.md`): hours ran at a median near 1.0 of estimate (0.4 to 1.9; S2 ran 1.9 with the restart and the SDK wait). The 400 lines per writer-hour rate held, so waves 3 and 4 keep the estimates above. Wave 2 (`wave/2.md`): S3 took about 152 writer-minutes against 3 hours, a ratio near 0.85.

### Rows

Journey rows, driven on a controlled Revit 2025 session by the driver, each naming its own route folders in `ROWS.md`:
- **J1 Rooms address journey.** A URL with a `DocumentKey` round trips. A Save As re-keys the Place and Work in one act. An act with a stale fence is refused. Two locals of one central open at once address separately. From S2, it extends to S5's six address cases.
- **J2 Fans address journey.** The same cases on Fans, plus the persisted Work apply from `MAIN-BROWSER-WORK`.
- **J3 Pea blocked run** (S-noask). A run that would have asked a question ends with a reason and one notice, and no request event exists.

Test rows: each slice's falsifier tests and `pnpm tla check --mutants`, stamped by the integrator's suite.

## Deletion criteria

- No legacy and no migrations, ever (owner, 2026-11-22). Each cutover drops records of the old shape.
- Each slice deletes what it replaces in the same slice: no adapters, no compatibility shims and no second producer. The plan check names each slice's deletions. The ones known so far:
  - S2: the session, open-ref and named-ref forms of `?target`, and openId as an address anywhere in the web app.
  - S4: four whole files, 833 lines (`tabs.ts`, `places.ts`, `route-retention.tsx`, `dock-layout.ts`), plus the stock state in mixed-purpose files. Plan check C FALSIFIED the "19 providers and 3 singletons" count: below `RootComponent` there are 14 app-owned provider sites, 23 counting the `RootDocument` ancestors. The named list is in `plan-check/C-shell-kernel.md`.
  - S5: the field-survival logic spread across `typed-mount.ts`.
  - S7: every frame-specific `env(titlebar-area-*)` read outside the frame folder.
- The map is deleted when S7 lands and the ledger sweep `docs` describes has run.

## Risk tier per surface

| Surface | Tier | Why |
|---|---|---|
| Acts that change a document (S2, S3, S5) | high | Wrong-document mutation is an integrity hold. Two locals of one central collide today. |
| Save As and detach re-keys (S5) | high | They touch Work. A re-key that is not atomic loses staged changes. |
| Host streams and cuts (S3) | high | A torn read shows the user, and can act on, a combination that never existed. |
| Shell kernel (S4) | medium | Every route mounts through it, but the breakers already covered its shape. |
| Contributions and frames (S6, S7) | low | Pure arrangement. Mistakes are visible and cheap to revert. |

## Decision log

- 2026-11-21: the shell is rebuilt from scratch as one deep module (LEDGER, Decided).
- 2026-11-22: Rulings 1–3: the F6 rule, TLA+ gates every slice that has ordering, and the crusade order.
- 2026-11-22: stable document keys, never openIds. The shell binds to `DocumentKey`.
- 2026-11-22: dropped fields are recoverable, and Save As carries fields atomically with Work.
- 2026-11-22: lawful loss is silent. Set-aside state is recorded for Pea and shown to no one by default.
- 2026-11-22: the state budget joins Ruling 2.
- 2026-11-22, the research read of DeepSeek Harness and Cordis, ruled with the owner:
  - Folded into S6: recursive collapse on retire (C2) and the fiber states as the model's skeleton (C3).
  - Deferred, with a trigger:
    - the `chain` and `hoc` slot kinds (C1), until a third party must wrap or elect itself into another route's pane;
    - runtime-switchable frame variants (C4), until A/B is wanted in a live installed session.
  - Spiked: the census of the Pea seam (C5), which gates S4's Pea-slot contract.
  - After the crusade: Pod contributions (C6). S6 is designed so they can be admitted later.
- 2026-11-22 (main agent): S0 and S2 added ahead of Ruling 3's order. S0 is the admission shape's kill criterion. S2 is the key every later slice uses. The owner can reopen this.
