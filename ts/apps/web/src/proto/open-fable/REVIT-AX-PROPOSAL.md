# Open / Sessions / Documents: Host read, SDK command and Pea AX proposal

Cleanroom round, 2026-12-13, base `1893a46cb`. Companion to the four variants at `/proto-open-fable`. The
shapes below are the ones `model.ts` in this folder already runs against fixtures, so every variant
is a working reading of this contract.

**Status of each claim.** _Observed_ means read on `main` (`instances.ts`, `open-model.ts`,
`pe-revit guide session`). _Proposed_ is new. _Unverified_ needs a live Revit proof before anyone
builds on it; those are collected in the last section.

## 1. The one idea: plan before press

Today a person learns that an open needs `--unsynced`, `--upgrade` or `--links allow` when the
launch refuses, after Revit has spent its time. Every hazard in the spec is a fact that can be known
**before** the press: the file's saved year, whether it is workshared, which linked files are
missing, whether this machine holds unsynced cloud work, which sessions are running and whether one
is stuck behind a dialog.

So the contract has one read that answers all of it, and one command that runs exactly what the read
described:

```text
machine.read   what is running, what is open, what is recent        (stateless, cheap)
open.plan      for this source and this ask: target, every flag,    (stateless, cheap, never launches)
               each refusal the run would hit
open.run       the same ask, run                                    (command; the press is the consent)
```

`open.plan` returns every SDK flag as a **facet** with one of five states. That state is the whole
progressive-disclosure rule, and it is the same rule for the person and for Pea:

| State     | Meaning                                               | A sentence                | B checklist | C chart          | D grid           |
| --------- | ----------------------------------------------------- | ------------------------- | ----------- | ---------------- | ---------------- |
| `ask`     | no safe default; the run refuses until answered       | damaged word              | damaged row | red buoy         | `? needs answer` |
| `set`     | the caller chose it                                   | bold word                 | bold row    | buoy             | bold cell        |
| `hazard`  | a default was taken that hides something worth a look | caution word              | caution     | caution          | caution          |
| `default` | quiet default, with the reason it is safe             | quiet word                | plain row   | sounding         | plain cell       |
| `na`      | cannot apply to this source or target, and says why   | counted, listed on demand | muted row   | "off this chart" | `—`              |

No flag is ever hidden, and no flag is ever a bare checkbox: a flag that cannot apply says why, and
a flag that must be answered is the loudest thing on the surface.

## 2. Host reads

All three are stateless reads (ADR 0071): no Work, no staging, safe to repeat.

### `machine.read` (replaces `instancesReading` with `read: "machine"` and the web's `modelRows`)

```ts
interface Machine {
  installedYears: number[];
  sessions: Session[];
  documents: OpenDocument[]; // flat, each names its session: one list, no nesting to re-join
  sources: Source[]; // recents ∪ open documents ∪ templates, deduplicated by identity
  acquisitions: Acquisition[];
}
interface Session {
  key: SessionKey; // pid + processStartUtc: an incarnation, never a bare pid
  name: string | null; // --id; null for an icon-started Revit
  year: number;
  pid: number;
  startedUtc: string;
  custody: "controlled" | "observed" | "foreign";
  refusal: Refusal | null; // why this caller cannot execute here (execution.code/detail today)
  owner: "you" | "pea";
  posture: "foreground" | "background";
  payload: "installed" | "checkout";
  addins: "private" | "all"; // today: shape.quarantine
  reload: "hot" | "none";
  health: "idle" | "running" | "starting" | "dialog" | "boot-blocked" | "stalled";
  operation: string | null; // plain words for what it is running
  dialogs: Dialog[]; // inline: a stuck Revit is a session fact, not a second read
}
interface Dialog {
  observationId: string; // binds process start and window lifetime, expires after 30 s
  title: string;
  body: string;
  buttons: string[];
  receiver: boolean; // false: a pre-load prompt nothing but a person can answer
  blocksBoot: boolean;
  observedUtc: string;
}
interface OpenDocument {
  key: DocumentKey;
  fence: Fence; // today's documentActTarget
  session: SessionKey;
  source: SourceKey;
  title: string;
  kind: "project" | "family";
  persistence: "local" | "cloud" | "detached" | "new";
  workshared: boolean;
  active: boolean;
  window: "windowed" | "headless";
  modified: boolean;
  upgradedFrom: number | null; // opened across a year, not yet saved
  acquisition: AcquisitionId | null;
  holdings: Holdings | null; // null = unread, never zero
}
interface Source {
  key: SourceKey; // cloud: [region, projectGuid, modelGuid]; local: normalized path
  selector: string; // the exact `doc open` source; never `recent:<title>`
  origin: "local" | "cloud" | "template";
  savedYear: number | null;
  savedYearFailure: string | null;
  workshared: boolean | null;
  centralPath: string | null;
  recentInYears: number[];
  lastOpenedUtc: string | null;
}
```

Decisions inside that shape:

- **Identity is the host's job.** `open-model.ts` deduplicates recents against open documents in
  the browser, by cloud GUID triple or path (_observed_). That join moves into `machine.read` so the
  web, Pea and the CLI agree on what "already open" means. `recent:<title>` stops being a selector
  the host ever emits: _observed_ in `open-model.ts`, title matching already refused a real model
  whose title prefixed its detached clones.
- **Dialogs are inline.** A session that is alive but wedged is the most important thing on the
  route; it must not need a second read to notice.
- **A foreign session is a row with a refusal, not an absence.** Its documents are `unread`.

### `open.plan`

```ts
interface OpenAsk {
  source: string; // a Source.selector
  template?: boolean;
  cloudVersion?: CloudVersion; // Pea only: an immutable APS version
  into: "auto" | { session: SessionSelection } | { start: StartAsk };
  window?: "windowed" | "headless";
  detach?: boolean;
  upgrade?: boolean;
  unsynced?: "keep" | "discard";
  links?: "allow" | "refuse";
  wait?: false | { deadlineSeconds: number };
}
interface StartAsk {
  year: number;
  posture?: "foreground" | "background";
  addins?: "private" | "all";
  id?: string;
}

interface OpenPlan {
  already: { document: DocumentKey; session: SessionKey } | null; // go to it; never open twice
  target: { reuse: SessionKey } | { start: StartAsk } | null;
  targetWhy: string; // "already running, same year as the file"
  facets: Facet[]; // every flag, always all nine
  refusals: Refusal[]; // exactly what open.run would refuse with
  request: OpenAsk; // the fully resolved ask: run this verbatim
  commandLine: string; // the equivalent `pe-revit doc open …`
}
interface Facet {
  key:
    | "into"
    | "posture"
    | "addins"
    | "window"
    | "detach"
    | "upgrade"
    | "unsynced"
    | "links"
    | "wait";
  state: "ask" | "hazard" | "set" | "default" | "na";
  value: string;
  why: string;
  choices: { value: string; does: string; refusal?: string }[];
}
```

Rules the plan owns (all implemented in `planOpen` here):

1. **Target.** Reuse the caller's running, unblocked session of the file's saved year; else start
   that year. A blocked session of the right year is named in `targetWhy` and skipped. An unread
   saved year or a year newer than any installed Revit is a refusal, never a guess.
2. **`upgrade`** applies only when the target year is above the saved year, and is then `ask`.
3. **`unsynced`** applies only to a cloud source. It is `ask` when this machine holds unsynced work,
   and a quiet `keep` with the reason "nothing unsynced here" when the plan found none. This removes
   the meaningless choice from the common cloud open while keeping the SDK's no-default rule where
   it protects work. (_Unverified_: see section 8.)
4. **`links`** is `ask` when the plan found missing links, naming each one; quiet when all are
   present; `na` when the file links nothing.
5. **`detach`** applies only to a local workshared model. Pea's asks force it.
6. **`posture` and `addins`** apply only when starting. `private` is refused with its reason on a
   year where private startup is unproven (_observed_: 2026 only today).
7. **`already`** short-circuits everything: the plan is "go to it" or "reload latest".

### `document.holdings`

Unchanged in substance from today's holdings reading (exact session, incarnation and document key;
costly; null observations refuse). It stays a separate read because it is the only costly one, and
every variant shows it as `unread` with a "Read holdings" verb until asked.

### `cloud.browse`

`{ at: hub | project | folder }` → children, one level per read, backed by `doc list --cloud`. Each
model row is a `Source` with the same key a recent of that model has, so browsing and recents never
disagree. Needs a signed-in Revit; without one it refuses `cloud.not-signed-in` with which session
to sign in.

## 3. Host commands

Commands are presses, not staged Work: a launch or a save has no draft to stage, and the press that
named the flags is the consent (ADR 0016, _observed_ in `instances.ts`). Each returns the SDK
envelope and dirties `machine`.

| Command                | Replaces                                | Input                                                                        | Notes                                                                                                                           |
| ---------------------- | --------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `open.run`             | `instances.open`                        | `OpenAsk` (normally `OpenPlan.request`)                                      | Re-plans server-side and refuses if the plan now differs in a facet that was `default`: the world moved between plan and press. |
| `session.start`        | `instances.start`                       | `StartAsk`                                                                   |                                                                                                                                 |
| `session.stop`         | `instances.stop`                        | session, `unsaved`                                                           |                                                                                                                                 |
| `session.recover`      | `instances.reset` + `instances.restart` | session, `unsaved`, `release?`, `restart?`                                   | One verb: reset already restarts when still blocked.                                                                            |
| `session.reload`       | (unexposed `hr`)                        | session, `restart: boolean`                                                  | Checkout sessions only; refuses `session.no-hot-reload` elsewhere.                                                              |
| `session.answer`       | `instances.dialogs`                     | session, `observationId`, `press: string \| null`                            | Press a named button or dismiss. The host acquires and releases the seat lease itself.                                          |
| `session.see`          | (unexposed)                             | session                                                                      | A read that returns a window image without taking focus. Listed here because it is session-addressed.                           |
| `document.save`        | `instances.save`                        | document, `to: self \| saveAs{out, worksets?} \| central{comment?, release}` | `release` moves inside `central`, where it means something.                                                                     |
| `document.reload`      | `instances.open` with `reload`          | document                                                                     | Its own verb: it is not an open.                                                                                                |
| `document.close`       | `instances.close`                       | document, `unsaved`, `release?`                                              |                                                                                                                                 |
| `document.focus`       | (none)                                  | document                                                                     | Bring an already-open document forward. The honest answer to "open" on an open row.                                             |
| `acquisition.handover` | `instances.handover`                    | acquisition                                                                  |                                                                                                                                 |
| `acquisition.release`  | `instances.cleanup`                     | acquisition, `unsaved`                                                       | Renamed: "cleanup" hid that it closes a document and may stop a Revit.                                                          |

Three shape changes from today:

- **`open.run` takes the plan's resolved request.** Today `launchUnsynced()` silently fills
  `--unsynced keep` in the browser (_observed_). That default moves into `open.plan`, where it
  carries its reason and can be `ask` instead.
- **No overloading.** `instances.open` today opens, creates from a template, reloads, and starts a
  Revit depending on which optional fields are set. `document.reload` and `session.start` are
  separate verbs; `open.run` only opens.
- **Wait is explicit.** `wait: false` returns a request id immediately; `open.result(requestId)` is
  the read that recovers it. The web uses it for a slow central so the route never blocks.

## 4. C# operations inside Revit

Process lifecycle stays in the SDK (out of process, behind `HostContributions`, ADR 0072). These are
the in-process facts the SDK cannot know. Keys follow the existing `[Op]` grammar.

```csharp
[Op("document.holdings", OpSubject.Document, OpTouches.Metadata,
    Does = "Read what this open document holds: unsaved changes, saved-not-synced state, borrowed "
         + "elements, owned worksets, central changes since the last sync and who is asking for "
         + "what. Unknown facts are null, never zero.",
    Title = "Read Document Holdings", Cost = OpCost.Bounded, Tier = OpTier.Default,
    Finds = ["holdings", "unsaved", "borrowed", "worksets", "sync", "requesters"])]
DocumentHoldings Holdings(DocumentHoldingsRequest request, RevitDocument document);

[Op("document.source.probe", OpSubject.None, OpTouches.Metadata,
    Does = "Read a model file without opening it: saved Revit year, workshared and central path "
         + "from BasicFileInfo, and each linked file with whether it resolves from "
         + "TransmissionData. Opens nothing and changes nothing.",
    Title = "Probe Model File", Cost = OpCost.Cheap, Tier = OpTier.Default,
    Finds = ["saved year", "links", "missing", "workshared", "before open"])]
SourceProbe Probe(SourceProbeRequest request);

[Op("document.cloud.unsynced", OpSubject.None, OpTouches.Metadata,
    Does = "Report whether this machine's cache of a cloud model holds saved work that was never "
         + "synchronized, with when it was saved. Null when it cannot tell.",
    Title = "Read Unsynced Cloud Work", Cost = OpCost.Cheap, Tier = OpTier.Default)]
CloudUnsynced Unsynced(CloudIdentity request);

[Op("document.sync", OpSubject.Document, OpTouches.Metadata,
    Does = "Synchronize this document with central, optionally returning everything it holds.",
    Title = "Synchronize With Central", Actor = OpActor.Human, Cost = OpCost.Mutation)]
SyncReceipt Sync(SyncRequest request, ProjectDocument document, SessionWrite scope);

[Op("document.discard", OpSubject.Document, OpTouches.Metadata,
    Does = "Close this document and drop its unsaved changes.",
    Title = "Discard Unsaved Changes", Actor = OpActor.Human, Cost = OpCost.Mutation)]
CloseReceipt Discard(DiscardRequest request, ProjectDocument document, SessionWrite scope);
```

```csharp
public sealed record DocumentHoldings(
    int? UnsavedChanges, bool? SavedNotSynced, int? BorrowedElements,
    IReadOnlyList<string> OwnedWorksets, int? CentralChangesSinceSync,
    IReadOnlyList<Requester> Requesters, DateTime ObservedAtUtc);
public sealed record SourceProbe(
    int? SavedYear, string? SavedYearFailure, bool? IsWorkshared, string? CentralPath,
    IReadOnlyList<LinkProbe> Links);
public sealed record LinkProbe(string Name, string Path, LinkKind Kind, bool Resolves);
```

Why `document.sync` and `document.discard` are their own `Actor = OpActor.Human` ops: the two acts
held for the person (ADR 0038, ADR 0052) become two keys Pea **cannot find or run**, instead of
branches inside `instances.save` and `instances.close` that return "held". The rule becomes
unrepresentable to break rather than documented.

`document.source.probe` is listed as an `[Op]` for its Revit-API path; where the SDK can read the
same OLE streams with no Revit running (it already reads `savedYear` for recents, _observed_), the
SDK path is preferred and the op is the fallback for cloud sources.

## 5. Refusals

One shape everywhere, SDK code first:

```ts
interface Refusal {
  code: string;
  says: string;
  fix?: string;
  detail?: string;
}
```

`says` is one plain sentence a person can act on; `detail` is the raw SDK envelope, one press away.
Codes the surface draws today:

| Code                                              | Says                                                                                   | Fix offered                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------- |
| `session.year-mismatch`                           | Opening a 2024 file in Revit 2026 upgrades it in memory; saving afterwards is one-way. | Say upgrade, or pick the file's own year. |
| `doc.saved-in-newer-revit`                        | Saved in 2026; Revit 2025 cannot open a newer file.                                    | Open in 2026 or later.                    |
| `session.year-not-installed`                      | No installed Revit is new enough.                                                      | Lists installed years.                    |
| `doc.saved-year-unread`                           | The saved year could not be read, so no Revit is picked for you.                       | Choose a year.                            |
| `doc.unsynced-required`                           | This machine holds 6 unsynced changes, saved 2 days ago. No default.                   | Keep or discard.                          |
| `doc.links-missing`                               | 2 linked files are missing: names.                                                     | Allow, or restore them.                   |
| `session.boot-blocked` / `session.dialog-waiting` | Waiting on "title".                                                                    | Answer the dialog or pick another Revit.  |
| `session.dialog-unreachable`                      | The prompt appeared before the SDK loaded.                                             | Answer it in Revit.                       |
| `session.foreign-root`                            | Another checkout started this Revit.                                                   | Drive it from there.                      |
| `session.reset-unsaved-open`                      | Dialogs dismissed, but N unsaved documents stayed open.                                | Save and close, or discard.               |
| `acquisition.unhanded-changes`                    | N changes in this copy were never handed over.                                         | Hand over, or discard.                    |

A refusal that names a missing answer is never a dead end: its facet is `ask` on the same surface.

## 6. Pea AX

**Discover.** Pea reads `machine.read` once. It gets sessions with custody, health and dialogs
inline, documents with their session, and acquisitions. There is no "default session": every act
names a `SessionKey` or goes through `open.plan`'s resolved target.

**Plan.** Pea calls `open.plan` with `into: "auto"`. For Pea the plan differs in three fixed ways:
the target is Pea's own background session (never the person's), `detach` is `set` and locked on a
workshared model, and a cloud source needs an explicit immutable `cloudVersion` (Pea never opens
the connected cloud model). An `ask` facet is a question Pea answers from the task or puts to the
person; it cannot be skipped because `open.run` refuses it.

**Act without asking.** Start a background Revit, open its own copy, read holdings, save its copy,
Save As to a new path, hand over, release a clean acquisition, answer a dialog in its own session.

**Held for the person.** Exactly two acts, both `OpActor.Human` ops: `document.sync` and
`document.discard` on a project document. Three commands inherit the hold when they would discard a
person's unsaved project work: `session.stop`, `session.recover` and `acquisition.release` with
`unsaved: "discard"`.

**Never collide.** Pea never targets a foreground session it does not own, never adopts an observed
Revit, and never opens the person's file in place. Its work is an **acquisition**:

```ts
interface Acquisition {
  id: AcquisitionId;
  source: SourceKey;
  session: SessionKey;
  document: DocumentKey | null;
  task: string; // what Pea is doing, in the person's words
  baseline: string;
  work: string; // paths
  changes: number;
  state: "working" | "handed-over" | "released";
  handover: {
    result: string;
    added: number;
    modified: number;
    deleted: number;
    uncompared: string[];
  } | null;
}
```

**Hand off.** `acquisition.handover` saves the copy to its reserved result path and writes a diff
plan against the baseline, naming what it could not compare. It never merges, loads back or syncs.
The person sees it on the same surface as their own documents (a Pea-toned berth in B and C, a
Pea-toned row in A, a Pea-toned line in D) and decides.

**Pea's lines on the manifest (variant D).** A queued open is a line whether a person or Pea wrote
it; Pea's lines wear the pea tone through the grid's `stagedBy`. This is the one place staging earns
its keep: a batch of opens is reviewable before it runs, where a single open is not.

## 7. Delete or merge

- **Delete `instances.*` as a namespace.** Thirteen verbs under four subjects (`open`, `session`,
  `document`, `acquisition`) replace ten under one. The word "instances" names nothing a person
  sees.
- **Delete `launchUnsynced()` and `isCloudSource()`** from the contract: the plan owns them.
- **Delete `modelRows()` in `open-model.ts`**: `machine.read` returns the join.
- **Merge `instances.reset` and `instances.restart`** into `session.recover`.
- **Split `instances.open`** into `open.run`, `document.reload` and `session.start`.
- **Move the two held acts out of `instances.save` and `instances.close`** into Human-only ops.
- **Delete `recent:<title>` as an emitted selector.** The SDK may keep accepting it at the CLI.
- **Delete the three-way `read` discriminator** on `instancesReading`: one read per noun.

## 8. Unverified, and what would prove each

1. **Unsynced cloud work is detectable without opening.** The plan's quiet `keep` depends on it. If
   Revit only reveals it while opening, `unsynced` stays `ask` on every cloud open and rule 3 in
   section 2 reverts to today's behaviour. Proof: a live drive on `windows-desk` that saves a cloud
   model without syncing, then reads the cache from a second process.
2. **Missing links are readable before opening** from `TransmissionData` for every link kind
   (Revit, CAD, IFC, point cloud) and for cloud-hosted links. Proof: probe a fixture model with one
   of each, compare with the dialog Revit raises on open.
3. **`session see` returns an image for a background (windowless) session's dialog.** Proof: a live
   drive against a boot-blocked background start.
4. **Re-planning inside `open.run` is cheap enough** to do on every press. Proof: time `open.plan`
   against a real recents list and a large central on a network share.
5. **Private add-in startup stays 2026-only.** The `addins` facet reads this from the SDK; nothing
   here hard-codes the year except the fixture.
