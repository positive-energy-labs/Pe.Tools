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
  autoSettle: boolean; archiveBlocked?: boolean
}

SessionView {  // one open conversation
  ref: SessionRef; title: string
  lineage: { root: SessionRef; parent?: SessionRef; parentTitle?: string
    kind?: SessionRow["kind"]; forkedFrom?: { session: SessionRef; message: MessageRef } }
  model: { provider: string; model: string; instanceId?: string; options?: ModelChoice["options"] }
  runs: ReadonlyArray<{ ref: RunRef; phase: RunPhase; startedAt?: DateTime; endedAt?: DateTime; reason?: string }>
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
  send(input: ({ session: SessionRef; model?: never } | { model: ModelChoice; session?: never })
              & { draftRevision: string; text: string; attachments: ReadonlyArray<AssetRef>;
                  context: PeContext }): Outcome<{ session: SessionRef; run?: RunRef }>
  cancel(input: { session: SessionRef; target?: { run: RunRef; attempt: string } }
                | { session: SessionRef; queued: RunRef }): Outcome<{ stopped: ReadonlyArray<RunRef> }>
  fork(input: { session: SessionRef; at?: MessageRef }): Outcome<{ session: SessionRef }>
  setModel(input: { session: SessionRef; model: string; options?: ModelChoice["options"] }
                | ModelChoice): Outcome<ModelChoice>
  organize(input: { session: SessionRef; act: RosterAct }): Outcome<void>
}
RosterAct =
  | { kind: "pin" } | { kind: "unpin" }
  | { kind: "settle" } | { kind: "unsettle" }
  | { kind: "snooze"; until: DateTime } | { kind: "unsnooze" }
  | { kind: "rename"; title: string } | { kind: "resumeQueue" }
  | { kind: "autoSettle"; enabled: boolean }
  | { kind: "archive" } | { kind: "restore" }
ModelChoice = { instanceId: string; model: string; options?: ReadonlyArray<{ id: string; value: string | boolean }> }
AgentModels = { defaultModel?: ModelChoice; models: ReadonlyArray<{ instanceId: string; model: string;
  provider: string; label: string; enabled: boolean; traits?: ReadonlyArray<ModelTrait> }> }
Outcome<A> = { ok: true; value: A } | { ok: false; refusal: "stale" | "missing" | "closed" | "unavailable" | "refused"; detail: string }
```

- A new-thread `send` requires the full `model` choice and creates the thread with its first message as one act. A follow-up names the existing `session` and uses its saved model. Retrying an accepted draft revision recovers its original receipt.
- The host supplies the parent title from its thread shell feed when available. Delegated and subagent sessions with a parent open from Lineage by the composer and link back to the parent. The sidebar and its search list forks as threads.
- The `agent-models` reading projects T3's provider catalog, per-model traits, and the workspace's saved default. Disabled instances are omitted. The composer groups choices by instance and reads an existing thread's selection from `SessionView.model`.
- `setModel` with an instance id writes the T3 project's default. With a session ref, the host takes the engine instance from the thread and writes its model and traits. The thread shape accepts a session ref, model and optional traits.
- `organize` uses `POST /pe/agent-sessions/organize`. Its empty success is encoded as `{ ok: true, value: null }`. The roster feed owns the resulting row, including title changes that arrive after acceptance. The host projects effective snooze and settlement from T3 and republishes when a snooze expires.
- `autoSettle` on a row says whether the session follows T3's settings. T3's server runs auto-settlement even with Pea as the only client. The settings form exposes the age threshold and merge toggle. A blank age threshold turns off age-based auto-settlement.
- Export uses `GET /pe/threads/:id/export` to download the session and its Pe receipts as JSON.
- `PeContext` carries mentions, Work links, the selected skill, and the viewer location captured when the person presses Send. The engine appends a read-only viewer note to the provider message and strips it from the displayed transcript. Chat has no pinned document. Each Revit document call requires an explicit `documentKey`.
- `cancel` requires the observed attempt while delivery is busy. A request without a target can stop background or child work while delivery is idle. The host checks the observed state before closing Pe write authority and interrupting T3 (F5).
- There is no `answer`. The question tool is deleted on every harness (shell ledger, 2026-11-22). A T3 runtime request that asks the person something is refused by the adapter, with a reply telling the model to stop and say what blocks it.
- `ItemRef`, `MessageRef`, `CallRef` and `AssetRef` are opaque branded strings.

### Composer

The host publishes the observed active run and attempt and projects queued human messages from T3. Interrupt dispatches the draft in one engine command. The engine's attempt events retire the old Pe tool authority and give the replacement its own. Cancel and Resume act on T3's queue. An unconfirmed submission exposes its last delivery choice and retry. The draft revision, text and attachment IDs identify a message across delivery choices. Each dispatch has a fresh command ID. The host retains delivery receipts independently of the transcript window.

One headless controller in `ts/apps/web/src/workbench/composer-controller.ts` with a thin React binding (`use-composer.ts`). The controller reads `SessionView` and calls `AgentHandle`. It owns per-session drafts with revisions in `sessionStorage`, compare-and-clear on the acknowledged revision, and the primary action.

New chats use the first 100 trimmed characters as the title. Rename edits it directly. Pe does not request generated titles. The pinned engine can still generate one after maintenance-only history or through the agent tool `t3_thread_update` with action `regenerate_title`. Either path may charge a different setup. Pe would need the engine to enforce the chat's exact provider and model with both fallbacks disabled before it could request generated titles.

The new-thread composer shows the project default from `agent-models`, saves picker changes through `setModel` and waits for acknowledgement. The first Send carries the displayed choice. When a saved model is unavailable, the composer asks for a choice. An existing thread's picker opens at Model and names the engine in its header. The picker footer opens Settings at Pea.

The `agent-composer-commands` reading scopes slash commands and user-invocable skills to the selected provider instance and Pea workspace. The slash picker inserts `/name ` into the draft. The engine translates a selected skill to the provider's skill token and adds a reference to the Pe context record when a message includes @ mentions. T3 expands that reference into provider input. The Pe session view restores the original draft wording for the transcript.

## Settings

T3's settings are reprojected, never re-authored. The host walks T3's own settings schemas from the packed `@t3tools/contracts` at the pinned tag (as T3's `managedSettings.ts` does; `ts/apps/host/src/engine/settings-spec.ts`): field path, type, title, description, choices, default and secret flag, for an allowlist of AGENT fields plus the Codex and Claude instance forms Pe lanes run. The allowlist is the only hand-written part. The host reads and patches through `server.getSettings` and `server.updateSettings`; the browser renders one generic form from that spec. T3's client and UI settings (87 fields: theme, layout, keybindings, sidebars) are never read. Report B classifies every field.

## Tools

T3 injects 95 MCP tools and has no setting that hides a group (report B). Every T3 tool stays allowed (owner, 2026-11-26): a deny list written per provider is not generalizable, and deferred listing keeps unlisted tools out of context. Tool filtering returns only as an upstream T3 setting that covers every driver, never a Pe patch (ADR 0040 rule 5). Delegation, task status and cancel, background wait, thread read and wait, scheduled tasks and workflows are the tools Pea relies on. `scheduled-tasks.ts` deletes in favor of T3's scheduler.

## Waves

| Wave | Slice | Seam (files it owns) | Falsifier |
|---|---|---|---|
| 1 | S1 engine | `apps/host/src/engine/**`, the sidecar mount in host start and stop, `agent-contracts/src/pea-session.ts` | a host test spawns pinned `t3` in a temp base dir, reads the roster, sends on a fixture provider, sees the run settle in `SessionView`, cancels a run, and a host stop leaves no T3 process; golden frames decode |
| 1 | S2 settings | `settings-spec.ts` over `@t3tools/contracts`, the host settings door, one generic form in web | the spec matches T3's schemas at the pin; a patch round-trips through `server.updateSettings` on the sidecar |
| 1 | S3 run binding | `packages/mcps` stdio and server binding, `control.ts`, `run-registry.ts` re-key | a Pea tool call from a T3 Codex and a T3 Claude session carries the T3 thread and run in its receipt (F1, F7); Stop refuses later calls with `run.closed` (F5) |
| 2 | S4 Pea slot | `apps/web/src/chat/**`, `apps/web/src/workbench/**` | the composer and transcript run over `SessionView` and `AgentHandle`; a subagent row opens its child session; `workbench/provider/**` is deleted |
| 3 | S5 cutover | every T3-CUTOVER row | each row deleted, merged or kept with a reason; F1 to F11 on a real Revit lane with the owner |

## Open defaults

Each is reopenable by the owner.

- The browser reads Pe-owned views, not T3's client runtime (report A: its closure is 26 packages and about 279k lines, and it still churns daily).
- The branch is the flag (root, 2026-11-26, amends ADR 0040 rule 1 for this track). Wave 3 deletes the ACP engine and the `--agent-engine` start option on `crusade/t3-engine`, so no dual path exists anywhere. Main keeps ACP until the owner merges the branch, and that merge is the flip, after F1 to F5 on a real Revit lane.
- T3's HTML render, `send_to_user` and `request_secret` tools are ADAPT, after wave 2.
