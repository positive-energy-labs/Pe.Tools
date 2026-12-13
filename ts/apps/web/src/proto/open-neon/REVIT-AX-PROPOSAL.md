# Revit / Host / Pea AX Contract Proposal — Open / Sessions / Documents

**Scope:** Cleanroom redesign of the Host Read, SDK Command, and Pea Agent Experience (AX) contract backing the unified Open / Sessions / Documents surface (`/proto-open-neon`).

**Grounding:** Derived from direct inspection of `ts/packages/host-contracts/src/agent/instances.ts`, `ts/packages/host-contracts/src/agent/reading.ts`, `ts/apps/web/src/machine/open-model.ts`, and the live `pe-revit` CLI (`guide session`, `session start --help`, `doc open --help`, `doc save --help`, `doc close --help`, `doc list --help`, `session dialogs --help`, `session see --help`, `session reset --help`).

---

## 1. Diagnosis: Why Today's `instances.*` Seam Fractures UX and AX

Today's contract in `instances.ts` and `reading.ts` exposes only a partial, asymmetric slice of `pe-revit`'s real mechanics:

| Gap in current contract (`main`)                                                                                                                                     | Real consequence for UI & Pea AX                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `launchUnsynced()` hardcodes `"keep"` for cloud opens and omits `"discard"`                                                                                          | Neither humans nor operators can discard stale local cloud caches from the app; `doc.unsynced-held` is never modeled upfront.                                                              |
| `instances.open` lacks `window: "windowed" \| "headless"`, `wait`/`deadline`, `sessionName`, `devLane` (`project`, `devtools`, `snapshot`), and dry-run `plan: true` | UI and Pea cannot run a preflight `--plan` before launching, cannot open headlessly in a foreground session, and cannot bound slow cloud/model opens with `--deadline`.                    |
| `instances.dialogs` only accepts `{ hwnd }` dismiss — no `--press "BUTTON"`, no `observationId`, no `seatLease`, and no `session see` window peek                    | Blocking modals (like `Security - Unsigned Add-In` or `Unresolved References`) cannot be inspected visually or answered by UIA button name without stealing Windows focus.                 |
| No Host Read for `doc list --cloud` (`--hub` / `--project` / `--folder`) or APS version listing                                                                      | Users cannot browse Autodesk Cloud hubs/projects/folders or pick an immutable APS `cloudVersion` URN for Pea acquisition from one surface.                                                 |
| No Host Read for `acquisitions` (baseline path, work copy path, diff preview, uncompared notes)                                                                      | `instances.handover` and `instances.cleanup` take an opaque `acquisition: string`, forcing UI/Pea to guess what changed before handing over.                                               |
| No `instances.hr` (hot reload / cold restart) or `doc.focus` verb                                                                                                    | Checkout developers must drop to the terminal for hot reload; clicking an already-open document cannot cleanly focus its Revit tab.                                                        |
| No `preflight` query                                                                                                                                                 | The UI must either duplicate SDK validation heuristics in TypeScript or wait 15 seconds for a live CLI refusal (`session.year-mismatch`, `doc.missing-links`, `session.foreign-worktree`). |

---

## 2. Unified Host Read Plane (`revit.machine.*`)

Replace the scattered `sdkMachineReadingSchema` + `sdkSessionReadingSchema` + `holdingsReadingSchema` patchwork with **five coherent, observation-fenced Host Readings** (all returning `Reading<T>` with explicit `observedAtUtc` and honest `null` for unread facts — never invented zeros):

### 2.1 `revit.census` (replaces `machine` revit slice + `sdk.sessions` + `sdk.doctor`)

Single machine-wide census of installed Revit years, every live Revit process, its custody boundary, open document headers, active modal summary, and Pea acquisitions.

```ts
interface RevitCensusReading {
  observedAtUtc: string;
  installedYears: readonly { year: number; privateAddinsDefault: boolean; executable: string }[];
  sessions: readonly {
    id: string | null; // null until an observed process is adopted
    pid: number;
    processStartUtc: string;
    descriptorPath: string | null;
    year: number;
    owner: "you" | "pea" | "foreign";
    custody: "controlled" | "observed" | "foreign-refused";
    execution: { allowed: boolean; code: string | null; detail: string | null };
    shape: {
      posture: "foreground" | "background";
      payload: "installed" | "checkout" | "snapshot";
      quarantine: boolean; // true = private add-ins
      reload: "none" | "hot";
      buildStamp: string | null;
    };
    health: "ready" | "running" | "boot-blocked" | "modal-blocked" | "booting" | "stalled";
    queuedOp: string | null;
    activeModal: {
      hwnd: string;
      title: string;
      observationId: string;
      expiresAtUtc: string;
    } | null;
    acquisitionId: string | null;
    documents: readonly OpenDocumentHeader[] | null; // null = bridge did not answer
  }[];
  acquisitions: readonly AcquisitionSummary[];
}
```

### 2.2 `revit.catalog` (unifies `recents`, `templates`, and lazy `cloud` browsing)

```ts
type RevitCatalogQuery =
  | { kind: "revit.catalog"; source: "recents"; years?: readonly number[] }
  | { kind: "revit.catalog"; source: "templates"; years?: readonly number[] }
  | {
      kind: "revit.catalog";
      source: "cloud";
      session: SdkSessionSelection; // requires a signed-in Revit session
      hub?: string;
      project?: string;
      folder?: string;
    };
```

- **Honest deduplication guarantee:** The Host computes `canonicalIdentity` (`cld://{region}/{projectGuid}/{modelGuid}` or case-normalized local path) server-side and joins `openIn: { sessionId, openId } | null` directly, eliminating client-side title/prefix collisions.
- Cloud items return `versions: readonly { versionNumber: number; urn: CloudVersionUrn; updatedAtUtc: string; author: string }[]` plus `unsyncedLocalCache: { detected: boolean; savedAtUtc: string | null } | null`.

### 2.3 `revit.holdings` (scoped per exact document lifetime)

Requires `{ session, process, document: DocumentActTarget, cursor?: string }`. Returns unsaved edit count, `savedNotSynced`, `centralChangesSinceSync`, borrowed elements (human Subject names + category + workset, paged ≤100), owned worksets, and active requesters.

### 2.4 `revit.window-peek` (wraps `session dialogs --json` + `session see`)

Requires `{ session, process, hwnd?: string }`. Returns:

- Live UIA dialog tree (`hwnd`, `observationId`, 30s TTL, `title`, `body`, `buttons: [{ id, label, uiaId }]`, `requiresManualInRevit`, `seatLease`).
- Windowless PNG/thumbnail capture data URI (`session see --hwnd`) captured **without changing Windows foreground focus**.

### 2.5 `revit.preflight` (stateless dry-run planner — wraps `--plan` + file header inspection)

Accepts any `RevitLaunchRequest` and runs **zero mutations** (fast local header check + SDK `--plan`):

- Inspects saved Revit year from OLE `BasicFileInfo`, checks local unsynced cloud cache, checks linked file existence, validates custody & target year, and returns:
  - `ready: boolean`
  - `resolvedTarget`: `reuse | start | already-open | refused`
  - `issues: readonly PreflightDiagnostic[]` (exact refusal codes + suggested flag patches)
  - `cliEquivalent: string`
  - `planSteps: readonly string[]`

> **UX Payoff:** Variants A (Launch Sentence), B (Preset Drawer), C (Patch Bay wire color/pedals), and D (Omnibox Preflight Strip) all drive directly off `revit.preflight` with **zero duplicated SDK heuristics in the browser**.

---

## 3. Unified Command & C# `[Op]` / SDK Contract

All session/document lifecycle commands live behind one namespace (`revit.*`), using explicit target identity (`session` + `process` + `expectSession` / `expectDoc` fences) and idempotent `requestId: UUID`.

| Command Key                  | Layer Owner                                   | Subject / Scope                      | Cost            | Human-Held Gate (for Pea)                                                                                                             |
| ---------------------------- | --------------------------------------------- | ------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `revit.session.start`        | Host → `pe-revit session start`               | Machine                              | Slow (10–60s)   | Never held (Pea starts `owner: "pea"` background sessions freely)                                                                     |
| `revit.doc.open`             | Host → `pe-revit doc open`                    | Target session or new start          | Slow (5–90s)    | Never held when opening into Pea acquisition; refused on human's active session unless explicitly requested                           |
| `revit.doc.focus`            | C# `[Op("doc.focus")]`                        | Exact `openId`                       | Instant (<50ms) | Human UI only (Pea never steals user focus)                                                                                           |
| `revit.doc.reload`           | C# `[Op("doc.reload")]` / `doc open --reload` | Exact `openId`                       | Medium (2–15s)  | Never held (non-destructive read from central)                                                                                        |
| `revit.doc.save`             | Host → `pe-revit doc save`                    | Exact `openId` + fence               | Medium          | **`self` (on project doc) & `central` (Sync) ALWAYS HELD** for person; `save-as` (new create-only path) & family save allowed for Pea |
| `revit.doc.close`            | Host → `pe-revit doc close`                   | Exact `openId` + fence               | Fast            | **`unsaved: "discard"` on modified project doc ALWAYS HELD** for person                                                               |
| `revit.session.dialog`       | Host → `pe-revit seat` + `session dialogs`    | `session` + `hwnd` + `observationId` | Fast            | Pressing publisher-trust buttons (`Always Load`) held for person; benign dismiss or Pea-owned background modal allowed                |
| `revit.session.hr`           | Host → `pe-revit hr`                          | Checkout session only                | Medium          | Dev lane only; cold `--restart` with modified project doc held                                                                        |
| `revit.session.reset`        | Host → `pe-revit session reset`               | Exact session incarnation            | Medium          | Held if `unsaved: "discard"` touches human's modified project doc                                                                     |
| `revit.session.stop`         | Host → `pe-revit stop`                        | Exact session incarnation            | Fast–Med        | Allowed autonomously on Pea-owned sessions holding only Pea docs; **held** on human sessions with unsaved project docs                |
| `revit.acquisition.handover` | Host → Acquisition engine                     | `acquisitionId`                      | Medium          | Never held (writes create-only result + diff plan; never touches central)                                                             |
| `revit.acquisition.cleanup`  | Host → Acquisition engine                     | `acquisitionId`                      | Fast            | `unsaved: "discard"` on unhanded project changes held for person                                                                      |

### 3.1 Proposed `revit.doc.open` Request & Response DTO

```ts
export interface RevitDocOpenRequest {
  requestId?: string; // idempotent replay UUID
  plan?: boolean; // dry-run without mutation
  source:
    | { kind: "local"; path: string }
    | { kind: "cloud"; cldUri: string; unsynced: "keep" | "discard" }
    | { kind: "aps-version"; projectId: string; itemId: string; versionId: string } // Pea immutable baseline
    | { kind: "template"; path: string };
  target:
    | { kind: "session"; selection: SdkSessionSelection; expectSession?: string }
    | {
        kind: "start";
        year: number;
        owner: "you" | "pea";
        id?: string;
        addins: "private" | "all";
        dev?: { project: string; devtools?: boolean; snapshot?: boolean };
      };
  flags: {
    window?: "windowed" | "headless";
    detach?: boolean; // local workshared only
    upgrade?: boolean; // allow older savedYear -> newer Revit without saving
    links?: "refuse" | "allow"; // default "refuse"
    wait?: "wait" | "no-wait"; // default "wait"
    deadlineMs?: number; // absolute bridge budget
  };
}

export interface RevitDocOpenReceipt {
  ok: boolean;
  requestId: string;
  planOnly: boolean;
  session: { id: string; pid: number; adoptedFromObserved: boolean; descriptorPath: string };
  document?: OpenDocumentHeader;
  acquisition?: { id: string; baselinePath: string; workCopyPath: string };
  warnings: readonly { code: string; detail: string; missingLinks?: readonly string[] }[];
  refusal?: {
    code:
      | "session.year-mismatch"
      | "session.year-older"
      | "session.boot-blocked"
      | "session.foreign-worktree"
      | "session.ambiguous"
      | "doc.unsynced-required"
      | "doc.unsynced-held"
      | "doc.missing-links"
      | "doc.detach-local-only";
    detail: string;
    suggestedFix?: Partial<RevitDocOpenRequest>;
  };
}
```

### 3.2 Proposed `revit.session.dialog` Request & Response DTO

Unifies `seat acquire` + `session dialogs --press|--dismiss` atomically behind one host-managed seat lease so neither UI nor Pea ever leaks a stale lease:

```ts
export interface RevitDialogActRequest {
  requestId?: string;
  session: { selection: SdkSessionSelection; process: ProcessIdentity; expectSession: string };
  hwnd: string;
  expectDialog: string; // fresh observationId (30s TTL)
  action: { kind: "press"; buttonIdOrLabel: string } | { kind: "dismiss" };
}

export interface RevitDialogActReceipt {
  ok: boolean;
  foregroundMoved: boolean;
  foregroundBefore?: string;
  foregroundAfter?: string;
  resumedOp?: string | null;
  refusal?: {
    code: "dialog.observation-expired" | "dialog.seat-busy" | "dialog.manual-required";
    detail: string;
  };
}
```

### 3.3 Proposed C# `[Op]` Additions in `Pe.App` / Bridge

Most lifecycle actions stay out-of-proc in `pe-revit` (they must work even when Revit is booting, wedged, or closed). Only **three** lightweight in-proc bridge ops are needed:

1. **`[Op("doc.focus")]`** — `Subject: DocumentKey`, `Touches: UIView`, `Cost: Instant`. Calls `UIDocument.ShowElements` / `RequestViewChange` / activates document tab cleanly without reopening.
2. **`[Op("doc.holdings.read")]`** — `Subject: DocumentKey`, `Touches: ReadOnly`, `Cost: Fast`. Returns structured `WorksharingUtils.GetCheckoutStatus` + `WorksharingTooltipInfo` + `ModelUpdatesStatus` + active borrow requests mapped to human Subject names (category + Mark/Type Name, never raw ElementId prose).
3. **`[Op("doc.cloud.browse")]`** — `Subject: Session`, `Touches: ReadOnly`, `Cost: Network`. Exposes signed-in Autodesk account Hub → Project → Folder → Model + APS version URNs through the same structured envelope as `pe-revit doc list --cloud --json`.

---

## 4. Host Work, Safety & Pea AX Workflow

### Why Launch/Lifecycle Actions Are Direct Consent Commands (Not Work-Staged)

Per ADR 0016 and ADR 0071, **Host Work** owns declarative edits inside a document (duct inputs, schedule cells, family parameters) that support Timeline undo (`?at=`). Starting a Windows process, answering a modal dialog, or synchronizing a central model are **imperative machine/lifecycle effects** — the button press _is_ the consent, recorded in the **SDK Receipt Tape** with idempotent `requestId` and exact CLI provenance.

### Two-Act Safety Boundary (ADR 0038 & ADR 0052)

Pea operates autonomously without interrupting the user, **except** for two hard-enforced project-document acts that always return `status: "held"` for human approval:

1. **Synchronize with Central** (`revit.doc.save` with `to.kind === "central"`) or **in-place overwrite** of a user's project document.
2. **Discard unsaved changes** (`unsaved: "discard"` on `doc.close`, `session.stop`, `session.reset`, or `acquisition.cleanup` when unhanded changes exist, or `unsynced: "discard"` on a user's cloud model).

### Ideal Pea Autonomous Workflow (Zero Collision with Human's Revit)

1. **Discover:** Pea reads `revit.census` and `revit.catalog` (`recents` or `cloud`). Sees the human already has `Hospital_Mech_R25.rvt` open with 3 unsaved edits in `pe-app-25-main`.
2. **Never collide:** Because `pe-app-25-main` is `owner: "you"`, Pea does **not** touch it. Instead, Pea calls `revit.preflight` with `target: { kind: "start", year: 2025, owner: "pea", addins: "private" }` and `source: { kind: "aps-version", ... }` (or local byte copy) + `flags: { window: "headless", detach: true }`.
3. **Acquire & Work:** `revit.doc.open` downloads the immutable APS version into `pea/baseline/<acqId>` and `pea/work/<acqId>`, certifies native independence, boots a background Revit (`pea-25-schedules`), and returns `{ acquisitionId, openId }`. Pea performs its schedule/family work headlessly without stealing focus.
4. **Recover transparently if blocked:** If a third-party modal wedges Pea's background session (`session.boot-blocked`), Pea reads `revit.window-peek`. If it is a publisher-trust prompt (`requiresManualInRevit` / `Always Load`), Pea surfaces it immediately as a `data-damage` alert on this route so the human clicks `"Load Once"` without leaving Pe.Tools.
5. **Handover (Never Auto-Sync):** When finished, Pea calls `revit.acquisition.handover({ acquisitionId })`. Host writes the create-only result file (`…_result.rvt`) and a structured diff plan vs. baseline (explicitly naming any uncompared view templates or geometry), surfacing the Pea Acquisition Card in the UI.
6. **Cleanup:** Once the human reviews or exports the handover artifact, either Pea or the human calls `revit.acquisition.cleanup({ acquisitionId, unsaved: "keep" })` — closing the work copy, terminating the background Revit process, removing temporary copies, and preserving the baseline + result + diff plan.

---

## 5. Deletions & Consolidations (One Clean Path)

To leave the codebase smaller and eliminate split-brain seams when graduating the winning variant:

| Existing Seam / Artifact                                                                   | Action           | Replacement                                                                                                                             |
| ------------------------------------------------------------------------------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `launchUnsynced()` hardcoded `"keep"` helper in `instances.ts`                             | **Delete**       | Explicit `source.unsynced: "keep" \| "discard"` inside `revit.doc.open` + `revit.preflight`                                             |
| Separate `/open`, `/session-admin`, `/instances` mental split                              | **Merge**        | One unified route (the winning variant's structure) backed by `revit.census` + `revit.catalog` + `revit.preflight`                      |
| Fragmented `sdkMachineReadingSchema` + `sdkSessionReadingSchema` + `holdingsReadingSchema` | **Consolidate**  | Five clean readings: `revit.census`, `revit.catalog`, `revit.holdings`, `revit.window-peek`, `revit.preflight`                          |
| `instances.dialogs` dismiss-only schema                                                    | **Replace**      | `revit.session.dialog` with atomic seat lease, `--press` & `--dismiss`, `expectDialog` observation fence, and `foregroundMoved` receipt |
| Client-side `modelRows()` cloud GUID deduplication in `open-model.ts`                      | **Move to Host** | Host `revit.catalog` joins canonical GUID/path identity with `revit.census` once so web, tray, and Pea see identical `openIn` state     |
| `recent:<title>` substring fallback                                                        | **Delete**       | Require exact local path, `cld://` URI, or APS `cloudVersion` from `revit.catalog` (prevents prefix collision on `…_DETACHED` clones)   |
