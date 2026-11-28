# T3 engine track

This is the map for moving Pea onto T3 Code as its agent engine, under [ADR 0040](../../adr/0040-t3-is-the-agent-engine-on-a-flagged-track.md). [T3-CUTOVER.md](../homes/T3-CUTOVER.md) holds the falsifiers (F1 to F11) and the deletion rows. The Pea seam it implements is the shell ledger's Owed line: one session feed, and `AgentHandle {send, cancel, fork}` as host acts. Branch `crusade/t3-engine`, cut from main 4b288683 on 2026-11-26. It replaces the parked `crusade/t3`, which is reference only. Research behind every default here: `.artifacts/runs/t3-engine-20261126/` (A: wire and state, B: settings and tools, C: Pe census).

## Shape

- **Engine = the published `t3` binary, pinned to `t3@0.1.13`** (tag v0.1.13, bc0f04da). Pe.Host spawns `t3 serve --base-dir <machine state>/t3 --host 127.0.0.1 --port <free>` and holds a bearer from `t3 auth session issue --token-only`. No T3 source is vendored and no `@t3tools/*` package is imported anywhere in Pe. The old track copied 220k lines; T3 merged 2224 commits in the week after our last pin, so a source copy cannot be kept current.
- **One host module speaks T3's wire**: `ts/apps/host/src/engine/`. It is the only code that knows T3's RPC names, records and auth. It decodes a Pe-owned subset of T3's JSON wire with Effect Schema at the boundary. Extra fields pass silently, so T3 churn outside the subset costs nothing, and churn inside it fails loudly at the decode. Golden frames recorded from the pinned binary are the drift test, re-recorded on every T3 bump.
- **The browser never sees T3.** It reads Pe's `SessionRow` roster and `SessionView` through the host's existing reading stream, and acts through the `AgentHandle` doors. T3's store is the one durable record of agent state; Pe's views are derived from it and never written back (Posture: one canonical state model).
- **Pea's tools must reach every T3 provider, not only Codex and Claude** (owner, 2026-11-26: Pe owns no per-provider integration code; see the agent ledger). T3 has no extra-MCP registry (report B), so today `pea` is written into the Codex and Claude homes only (`t3-provider-homes.ts`, a stopgap). The target is one T3 setting that hands extra MCP servers to every driver, asked upstream. Until it exists, every other driver runs without Pea's tools.
- **The firm key is injected into the T3 instance environment at spawn** and is never written to a T3 file (ADR 0040 rule 6). Pea threads run in T3 `full-access` (rule 7).

## The contract

Written once here; every slice codes against it verbatim. It lives in `ts/packages/agent-contracts/src/pea-session.ts` as Effect Schemas. Names are Pe's, never T3's.

```ts
SessionRef     // opaque branded string; today it carries a T3 thread id, but nothing parses it
RunRef         // the existing {thread, turn} from run-registry.ts; thread = SessionRef, turn = the T3 run id
RunPhase       = "queued" | "starting" | "running" | "waiting" | "completed" | "interrupted" | "failed" | "cancelled"

SessionRow {   // one roster entry
  ref: SessionRef; title: string; root: SessionRef; parent?: SessionRef
  kind: "thread" | "fork" | "delegated" | "subagent"
  phase: RunPhase | "idle"; updatedAt: DateTime; archived: boolean
  pinned: boolean; shelf: "active" | "snoozed" | "settled"; snoozedUntil?: DateTime
  autoSettle: boolean; archiveBlocked?: boolean; regeneratingTitle?: boolean
}

SessionView {  // one open conversation
  ref: SessionRef; title: string
  lineage: { root: SessionRef; parent?: SessionRef; parentTitle?: string
    kind?: SessionRow["kind"]; forkedFrom?: { session: SessionRef; message: MessageRef } }
  model: { provider: string; model: string; instanceId?: string; options?: ModelChoice["options"] }
  runs: ReadonlyArray<{ ref: RunRef; phase: RunPhase; startedAt?: DateTime; endedAt?: DateTime; reason?: string }>
  queue: ReadonlyArray<{ id: QueuedRef; text: string }>        // messages waiting behind the active run
  items: ReadonlyArray<Item>                                   // ordered; keyed by ItemRef, stable across updates
  children: ReadonlyArray<{ ref: SessionRef; title: string; phase: RunPhase | "idle"; kind: "delegated" | "subagent" }>
  background: ReadonlyArray<{ id: string; title: string; phase: RunPhase }>
  usage?: { used: number; window?: number }
}

Item =
  | { kind: "user";      ref: ItemRef; run?: RunRef; text: string; attachments: ReadonlyArray<AssetRef>; context: PeContext }
  | { kind: "assistant"; ref: ItemRef; run: RunRef; text: string; streaming: boolean }
  | { kind: "reasoning"; ref: ItemRef; run: RunRef; text: string; streaming: boolean }
  | { kind: "tool";      ref: ItemRef; run: RunRef; call: CallRef; name: string; title: string; phase: "running" | "done" | "failed"; input?: unknown; output?: ToolOutput }
  | { kind: "plan";      ref: ItemRef; run: RunRef; steps: ReadonlyArray<{ text: string; done: boolean }> }
  | { kind: "notice";    ref: ItemRef; run?: RunRef; text: string }

AgentHandle {  // host acts; each returns one typed outcome, never throws across the wire
  send(input: { session?: SessionRef; model?: ModelChoice; draftRevision: string; text: string; attachments: ReadonlyArray<AssetRef>;
                context: PeContext; mode: "auto" | "queue" | "steer" }): Outcome<{ session: SessionRef; run?: RunRef; queued?: QueuedRef }>
  cancel(input: { session: SessionRef; run?: RunRef }): Outcome<{ stopped: ReadonlyArray<RunRef> }>  // stops the run and its subtree
  fork(input: { session: SessionRef; at?: MessageRef }): Outcome<{ session: SessionRef }>
  setModel(input: { session?: SessionRef } & ModelChoice): Outcome<ModelChoice>
  organize(input: { session: SessionRef; act: RosterAct }): Outcome<void>
}
RosterAct =
  | { kind: "pin" } | { kind: "unpin" }
  | { kind: "settle" } | { kind: "unsettle" }
  | { kind: "snooze"; until: DateTime } | { kind: "unsnooze" }
  | { kind: "rename"; title: string } | { kind: "regenerateTitle" }
  | { kind: "autoSettle"; enabled: boolean }
  | { kind: "archive" } | { kind: "restore" }
ModelChoice = { instanceId: string; model: string; options?: ReadonlyArray<{ id: string; value: string | boolean }> }
AgentModels = { defaultModel?: ModelChoice; models: ReadonlyArray<{ instanceId: string; model: string;
  provider: string; label: string; enabled: boolean; traits?: ReadonlyArray<ModelTrait> }> }
Outcome<A> = { ok: true; value: A } | { ok: false; refusal: "stale" | "missing" | "closed" | "unavailable" | "refused"; detail: string }
```

- `send` with no `session` creates the thread and sends its first message as one act.
- The host supplies the parent title from its thread shell feed when available. Delegated and subagent sessions with a parent open from Lineage by the composer and link back to the parent. The sidebar and its search list forks as threads.
- The `agent-models` reading projects T3's provider catalog, per-model traits, and the workspace's saved default. Disabled instances are omitted. The composer groups choices by instance and reads an existing thread's selection from `SessionView.model`.
- `setModel` writes the T3 project's default when the input omits `session`. With `session`, it writes that T3 thread's selection. The composer keeps a new thread's model and traits in its local draft and sends them with the first message. Without a draft choice or a saved default, the first send points back to the picker.
- `organize` uses `POST /pe/agent-sessions/organize`. Its empty success is encoded as `{ ok: true, value: null }`. The roster feed owns the resulting row, including title changes that arrive after acceptance. The host projects effective snooze and settlement from T3 and republishes when a snooze expires.
- `autoSettle` on a row says whether the session follows T3's settings. T3's server runs auto-settlement even with Pea as the only client. The settings form exposes the age threshold and merge toggle. A blank age threshold turns off age-based auto-settlement.
- Export uses `GET /pe/threads/:id/export` to download the session and its Pe receipts as JSON.
- `mode: "auto"` follows T3's own rule: steer the active run unless steering is blocked, else queue. `PeContext` carries Pe targets, mentions, Work links, and the selected skill.
- `cancel` requires the observed run while delivery is busy. A request without a run can stop background or child work while delivery is idle. The host checks the observed state before closing Pe write authority and interrupting T3 (F5).
- There is no `answer`. The question tool is deleted on every harness (shell ledger, 2026-11-22). A T3 runtime request that asks the person something is refused by the adapter, with a reply telling the model to stop and say what blocks it.
- `ItemRef`, `MessageRef`, `CallRef`, `QueuedRef` and `AssetRef` are opaque branded strings.

### Wave 2 additions

Added 2026-11-26 from the composer design (`.artifacts/runs/t3-engine-20261126/D-composer-design.md`). The host computes admission so that the browser never rebuilds it from run, child or background phases.

```ts
MessageDraft = { text: string; attachments: ReadonlyArray<AssetRef>; context: PeContext }
Delivery     = { busy: false } | { busy: true; steerBlocked: boolean; run: RunRef }

SessionView += {
  delivery: Delivery                                   // replaces any browser-side "is it running" derivation
  queueHeld: boolean                                   // a Stop holds the queue until the next human send
  queue: ReadonlyArray<MessageDraft & { id: QueuedRef }>   // replaces the text-only queue row
}

AgentHandle += {
  editQueued(input: MessageDraft & { session: SessionRef; id: QueuedRef; draftRevision: string }): Outcome<void>
  promoteQueued(input: { session: SessionRef; id: QueuedRef; to: { kind: "start" } | { kind: "steer"; run: RunRef } }): Outcome<void>   // `to` is what the composer observed in `delivery`; a changed run is refused `stale`
}

AssetPort {   // Pe-owned, separate from agent acts
  stage(input: { name: string; mimeType: string; bytes: Blob }): Outcome<AssetRef>
}
```

- `ok` means accepted. The session feed, not the act's reply, is the authority for the transcript and the queue.
- A send that arrives while a Stop is settling is queued by the host, never refused.
- Pe fences the named run and any descendant whose ancestry includes it. T3 v0.1.13 defers the child interrupt. The pinned-sidecar test starts a child after Pe's fence and observes both the refused context and T3's later interrupt.

### Composer

One headless controller in `ts/apps/web/src/workbench/composer-controller.ts` with a thin React binding (`use-composer.ts`). The UI sees only `view(key, alternate)` and `dispatch(intent)`. The controller owns per-session drafts with revisions in `sessionStorage`, compare-and-clear on the acknowledged revision, the primary action (send, steer, queue, stop, save), queued edits and promotion. It reads `SessionView` and calls `AgentHandle`. It never mirrors the feed. Chosen over a pure reducer plus binding (design candidate A) because the reducer's binding has to carry act settlement and the save-then-promote sequence, which is policy leaking out of the module. Reopenable.

The `agent-composer-commands` reading scopes slash commands and user-invocable skills to the selected provider instance and Pea workspace. The slash picker inserts `/name ` into the draft. The engine translates a selected skill to the provider's skill token and adds a reference to the Pe context record when a message includes @ mentions. T3 expands that reference into provider input. The Pe session view restores the original draft wording for the transcript and queue.

## Settings

T3's settings are reprojected, never re-authored. A codegen script walks T3's own settings schema AST at the pinned tag (as T3's `managedSettings.ts` does) and emits `agent-settings.generated.json`: field path, type, title, description, choices, default and secret flag, for an allowlist of AGENT fields plus every provider driver's instance form. The allowlist is the only hand-written part. The host reads and patches through `server.getSettings` and `server.updateSettings`; the browser renders one generic form from the generated file. T3's client and UI settings (87 fields: theme, layout, keybindings, sidebars) are never read. Report B classifies every field.

## Tools

T3 injects 95 MCP tools and has no setting that hides a group (report B). Every T3 tool stays allowed (owner, 2026-11-26): a deny list written per provider is not generalizable, and deferred listing keeps unlisted tools out of context. Tool filtering returns only as an upstream T3 setting that covers every driver, never a Pe patch (ADR 0040 rule 5). Delegation, task status and cancel, background wait, thread read and wait, scheduled tasks, the queue and workflows are the tools Pea relies on. `scheduled-tasks.ts` deletes in favor of T3's scheduler.

## Waves

| Wave | Slice | Seam (files it owns) | Falsifier |
|---|---|---|---|
| 1 | S1 engine | `apps/host/src/engine/**`, the sidecar mount in host start and stop, `agent-contracts/src/pea-session.ts` | a host test spawns pinned `t3` in a temp base dir, reads the roster, sends on a fixture provider, sees the run settle in `SessionView`, cancels a run, and a host stop leaves no T3 process; golden frames decode |
| 1 | S2 settings | the codegen script, `agent-settings.generated.json`, the host settings door, one generic form in web | regenerating at the pin is byte-stable; a patch round-trips through `server.updateSettings` on the sidecar |
| 1 | S3 run binding | `packages/mcps` stdio and server binding, `control.ts`, `run-registry.ts` re-key | a Pea tool call from a T3 Codex and a T3 Claude session carries the T3 thread and run in its receipt (F1, F7); Stop refuses later calls with `run.closed` (F5) |
| 2 | S4 Pea slot | `apps/web/src/chat/**`, `apps/web/src/workbench/**` | the composer and transcript run over `SessionView` and `AgentHandle`; a subagent row opens its child session; `workbench/provider/**` is deleted |
| 3 | S5 cutover | every T3-CUTOVER row | each row deleted, merged or kept with a reason; F1 to F11 on a real Revit lane with the owner |

## Open defaults

Each is reopenable by the owner.

- The browser reads Pe-owned views, not T3's client runtime (report A: its closure is 26 packages and about 279k lines, and it still churns daily).
- The branch is the flag (root, 2026-11-26, amends ADR 0040 rule 1 for this track). Wave 3 deletes the ACP engine and the `--agent-engine` start option on `crusade/t3-engine`, so no dual path exists anywhere. Main keeps ACP until the owner merges the branch, and that merge is the flip, after F1 to F5 on a real Revit lane.
- T3's HTML render, `send_to_user` and `request_secret` tools are ADAPT, after wave 2.
