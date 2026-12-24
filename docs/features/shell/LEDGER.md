# shell ledger

The app shell owns the sentence line, desk, Find, control panel, Places, pane arrangement and notice surfaces under [`RootComponent`](../../../ts/apps/web/src/routes/__root.tsx). Design language stays in the [design-system ledger](../design-system/LEDGER.md). The route kernel stays in the [routes ledger](../routes/LEDGER.md).

## Decided

- 2026-12-19, owner: time tracking gets no built-in screen yet. The recorder ships silently, diagnostics exports from coworker machines tune it, and screens come later as Pod Pages a coworker can copy and change ("I want to allow my coworkers to create their own time tracking ui's to fit thier own needs and preferences"). Judgment about what a span was belongs to Pea in chat ([ADR 0076](../../adr/0076-private-local-activity.md)). Delivering finished entries to an outside time system is out of scope until that system is a real project.
- 2026-12-24, owner ("go"): `shell.activity` shows Bluebeam Studio session actions, read at request time from the history Revu 21 keeps on disk (`%LOCALAPPDATA%\Revu\data\Sessions\<server>\<session>\data.db`). Bluebeam owns the fact and Pe keeps no copy ([ADR 0061](../../adr/0061-each-fact-has-one-owner-the-timeline-is-a-view.md)). Its time is Bluebeam's server clock in .NET ticks, so it orders against Tray rows for display only. Every attendee's actions are included and `by.self` marks the person's own, because the owner wants coworker corroboration ("yes include coworker session activity"). PROVEN[this machine, Revu 21.10 running, `639e860db`]: the person's own 174 rows in 5 ms, equal to an independent count, and the join event matched Revu's log to the second.
- 2026-12-24, owner ("go build the chat read"): `shell.activity` shows one `chat` row per Google Chat message: time, conversation (`dm` or `space`, with its name), thread and sender, with `by.self` for the person's own. No message text is read or kept. Every five minutes the Host uses a browser its relay already holds: it opens a hidden tab on `chat.google.com`, reads the conversation list from the page, and asks Chat's own web API (`list_topics`, `get_members`) from inside that page, so there is no Google app, key or consent screen of ours. The first run reaches back 14 days and later runs ask only for conversations active since the last one. Unlike Bluebeam, Pe keeps a copy (`pe.db` namespace `private_chat`), because Google's store answers only while a browser is attached and the read must answer without one; `coverage.chat` says when it was copied and how far back, and is null when it never was. Rejected: scrolling the rendered conversation (slow, and a hidden tab renders late), and a Google Chat API app (needs a cloud project and admin consent per firm). Proven on one machine against a signed-in everyday browser: 1,592 messages in 34 conversations from 22 people in 15 s, the next run 2 s, the read 8 ms, focus and tab strip unchanged.
- 2026-12-01, saved-state resets appear only in the host log. The Register draws live work, receipts and sent-file events.
- 2026-11-21, kaitpw: the shell is rebuilt from scratch through protoui ("burn the app shell to the ground, it is atrocious is basically every way"). Each variant must be "at least vaguely mergable", so variants read real hooks on a live Chadds Revit 2025 lane and mock only what has no reader. "visual feedback is the most important piece of this."
- 2026-11-21, kaitpw, round 1 scope: five variants ("I like 5 variants ... the more the merrier"); desktop first. The tray is not designed this round ("tray is not even close to settled yet ... i only have it there to save the idea").
- 2026-11-21, kaitpw, direction: the shell becomes one deep module like the route kernel ("i forgot that wanted to centralize the shell too. deep modules!"). Scoping is open; see Open.

- 2026-11-21, kaitpw, scope correction after skimming round 1 traces: the target is "everything around the product that the product doesnt control. from a visual standpoint one huge thing that bugged me was our panes, the rails associated with them, the tool tabs, **tool targeting**, and the pane behavior." Variant E is the lead signal because "it reimagines what is the page and what are utilities around it". Plainly: round 2 is about the frame (panes, rails, Places tabs, how a tool picks its target document, pane open/fold/resize), not about status readouts. E is unproven with Pea in the mix and undriven by kaitpw.

- 2026-11-21, kaitpw after driving variant E: "e is super sick, but it made me realize something: we deliver our app as a pwa AND webapp. which means pwa needs to reserve space for the min/max/close of the pwa window somehow". Plainly: every round 2 frame must work under Window Controls Overlay (manifest `display_override: ["window-controls-overlay", ...]`, `ts/apps/web/public/manifest.json`) and in a plain browser tab. Today only `navigation/app-bar.css:281` reads `env(titlebar-area-*)`.

- 2026-11-21, kaitpw on variant D: "timeline is also beautiful. i dont think it should end up in the topbar where it is now, but some version of it somewhere im pretty psyched abt." Plainly: the timeline survives as a product piece; its home is not the topbar.
- 2026-11-21, kaitpw on a crop of the top 230px of `/duct-systems` under D: "how busy and horrid the top area of our app is ... like wtf. its complretley unparsable." The crop stacks five chrome rows before content (timeline band; dock head with Pea title, Places tabs and the Ducts band; pane titles Chat, Systems, Picture, Rulings; pane toolbars; pane sub-controls) and says "Ducts" three times, the Work "A" twice, Work state three ways (Start this Work to edit, Start, No activity yet), and names the Pea pane three ways (Pea, Chat, the Threads rail). Round 2 enforces a vertical budget and says each fact once.

- 2026-11-22, kaitpw accepted three rulings from the shell-architecture counsel ("yeah all 3 sound good to me"). Evidence: `.artifacts/runs/shell-muse/SYNTHESIS.md` and `.artifacts/runs/shell-f6/cold/REVIEW.md`, both in this worktree.
  - **Ruling 1, the F6 cross-reading rule.**
    - Every host reading carries a single `ShellBasis` (`(incarnation, epoch, seq)` — `rev` in schema) stamped per domain in `cut[d].basis`, minted from one host snapshot (amended by `w1-host-floor`, which removed the redundant per-domain `vector` from each frame). A new incarnation or epoch opens with a full cut.
    - The browser displays only closed cuts. It displays the newest closed cut among the buffered readings, because closure over only the latest reading per domain starves under churn (`cold/churn/Churn.tla`).
    - When newer readings are not closed, the browser keeps the last closed cut and marks it stale.
    - An act carries the Basis of each domain it read. The host refuses the act if any of those Bases moved.
  - **Ruling 2, TLA+ gates every slice that has ordering or concurrency.** Each such slice carries:
    - a small model;
    - red mutants, each killed by its target invariant;
    - a cold false-green read;
    - trace hooks into the real code.

    Pure data, for example the layout solve, gets types and property tests instead.
  - **Ruling 3, the crusade order.**
    1. Laws as `@pe/runtime` primitives.
    2. Host-owned shared state, with one stream per domain.
    3. The shell, K7. It includes the admission slice from the address-targeting muse.
    4. Typed contributions, after `.artifacts/runs/shell-f6/vscode-map.md`.
    5. Frames that only arrange slots.
- 2026-11-22, kaitpw on document identity: "stable document keys, rather than the temporary openIds that I absolutely hate."
  - It is queued as the parked item "one document name, and the SDK `DocumentKey` fix for two locals of one central" in `docs/features/host/CONVERGE-MAP.md`.
  - Main agent's reading, which the owner can reopen: the shell binds to `DocumentKey`, and the open lifetime is a Basis fence, never an address.
- 2026-11-22, kaitpw, why re-keying matters: "I more and more want to P to be doing work on disposable models. Either in the background or in the foreground along with the user. Just so that we made it even harder to sync bad changes to the central model." So re-keying (Save As, detach, clone) is a routine Pea act. (The same day's ruling that a Place keeps fields per `DocumentKey` is superseded by the 2026-11-30 Place rulings below.)
- 2026-11-22, kaitpw, the lawful-loss boundary for the admission slice: a field that arrives with no document of its own (a deep link that names, for example, Level 9, opened against a model with no Level 9) and that the roster rejects is dropped. "i would say drop it, and honestly im not even sure we need a message saying so."
  - This is the only lawful loss. Every field that has a document is parked in the Place under that `DocumentKey`.
  - No notice is required: "pwa has no search and lay users cant/wont read urls for the most part. we need urls to be maximally portable but corruptions like this, or whatever u wanna call them, shouldn't block action or even become a user concern i think".
- 2026-11-22, kaitpw accepted a state budget to go with Ruling 2 ("yes pls"). The context: the round-2 two-entry admission check passed 103M distinct states at about 40 minutes and was stopped unfinished.
  - Each slice model finishes its default scope in a few minutes.
  - Going over that budget is read as a design smell first: redundant stored state, or too many independent writers. Only after that is it a reason to tune the model.
  - Every slice's cold read includes a state audit:
    - each variable is classed as real, derivable, or check-only;
    - symmetric constants are named;
    - the model is rerun under symmetry and a view that leaves out the check-only variables, and the drop in states is reported.

- 2026-11-22, kaitpw, on records keyed by openId or session (saved Work, tabs, thread heads, mentions): "yes, no legacy no migrations ever!!!! that applies to everything unless you think its absolutely life and death critical". Plainly: every cutover in the crusade drops old-shape records and writes no migration. The one exception is a case the main agent argues is life and death critical, and it is put to the owner.
- 2026-11-22, kaitpw: "I want full shape all in same crusade". The SDK document-identity work is a slice of this crusade with its own implementor, not a separate run.

- 2026-11-22, kaitpw, the customization boundary (from a research read of DeepSeek Harness and its Cordis kernel, relayed by the research agent): the kernel and host are the product's identity, not a customization surface. In the owner's words, he doesn't know "what would be 'us' if the kernel/host were replaceable — it'd be a strange existential Theseus's ship problem. I only want users to customize the high level stuff. My product thesis is that the kernel is what unlocks custom, user-made tools in any substantial way."
  - Plainly: customization lives above a stable kernel.
  - No runtime plugin container (Cordis or similar), service accessor, or second DI runtime goes into the kernel, the host or K7.
  - Runtime reconciliation, if it is ever wanted, belongs only at the browser contribution layer or in an isolated Pod realm.

- 2026-11-22, kaitpw: the agent question tool is deleted on every harness. "I personally hate the question tool on every harness. openai models can continue with a question up, but then if its long running work u have no idea when it popped up nor if the model already took their own default. claude questions hang the agent stream ... its much better for an agent to just stop when something is genuinely blocking, sep bc we have notifs. and question tool is just extra context".
  - Plainly: Pea's handle is `{send, cancel, fork}`. A genuine block ends the run with a reason, which yields one derived notice, and the person answers with their next message.
  - The question form, the pending-ask UI and the request events are deleted. It lands in wave 1 of the crusade.
  - UNPROVEN: that each harness can disable its question tool. Where one can't, the adapter refuses the question and tells the model to stop and say what blocks it. Tool-permission requests are a separate kind of request, and the slice checks them before touching them.
- 2026-11-22, kaitpw ("yes"):
  - The Pea pane is one opaque slot body in K7, so S4 builds nothing on `useWorkbench()`. The Pea seam (session-event log plus `AgentHandle`, from the C5 census) is the next crusade, not this one.
  - The default scope of the admission model is one history entry, checked exhaustively in seconds. The two-entry run is a bounded, optional check, not a gate.
  - The fork authority defect (`apps/host/src/harness/threads.ts:2126`) is fixed in wave 1.

- 2026-11-22, kaitpw, the remaining design defaults:
  - **The plan exit is deleted.** "plan mode is uuseless. and i dont thinnk it even renders so yes def delete". S4 deletes the composer's plan control (`chat/composer-head.tsx:329`) and its route command.
  - **Slot kinds.** "those 4 are all i thought we had anyways". There are four kinds: pane body, picture, sheet and overlay.
    - Goal (the kernel-drawn list of what is still unresolved, used by the Pods route, `route/slots/goal/pane.tsx`) becomes a standard pane body the kernel supplies. It is no longer a slot kind.
    - The picture's `overlay` hook (custom drawing beyond the closed marks, used by Fans and Duct Systems) becomes the one overlay slot.

- 2026-11-22, the construction law (every r5 breaker reached it on its own; `.artifacts/runs/shell-muse/SYNTHESIS.md`). An invariant holds only as variant structure inside one value, or behind a sole token-checked constructor that copies its input. It does not hold when it rests on a brand, a comment, two fields that must agree, a fence value the caller supplies, an aliased input, a retained view, or an unversioned id.
- 2026-11-22, deferred with a trigger (research read of DeepSeek Harness and Cordis): the `chain` and `hoc` slot kinds wait until a third party must wrap or elect itself into another route's pane; runtime-switchable frame variants wait until A/B is wanted in a live installed session.
- 2026-11-22, document identity: [ADR 0060](../../adr/0060-a-document-is-addressed-by-its-key.md).
- 2026-11-23, owner via the root: the contribution lease keeps its retire lifecycle (`subscribe`, `whenDisposed` and its model, purge census C9), because Pods will be admitted through it. Root ruling, reopenable: a model action with no production caller is checked in the model only, and no production echo API comes back for it. Evidence in `.artifacts/runs/shell-crusade-20261122/wave/5.md`.
- 2026-11-23, kaitpw on S7b: the protoui port of H proved that a frame variant costs at most 2 files for slot arrangement and FALSIFIED it for frame chrome. "protoui means nothing without it." Plainly: frame chrome is reached only through frame-owned seams, and a frame-local patch in a variant is a seam defect, fixed in the kit or the frame. H's identity is `frame/desk.tsx` plus `frame/desk.css` (PROVEN by numstat at a68f648e).
- 2026-11-24, the frame-chrome seams (S7b round 2, on main at 8f12e8a3; `.artifacts/runs/shell-crusade-20261122/wave/6.md`):
  - rail: `PaneRailFrame {render, place}`, by context to every split under the frame, route splits included. `place: "corner"` takes no strip and hands the rail to the head of the first pane still open on that edge;
  - ground: the kit's `Ground` and `frame.ground`, with a `desk` plane (`--pe-desk`) below page in both themes;
  - top chrome: `FrameRoot` `bar`, and `AppBar` `lead`, so the plate leads the caption row with one offset that the fit counts;
  - Pane `head: false` keeps the title as the accessible name and draws no head row;
  - `useShellNavigation().retarget(tab, key)` moves a Place onto another document in the host (`retarget-place`), never through the address;
  - focus: expanders carry `data-expands=<leaf id>`, and the keeper matches pane identity before labels.
- 2026-11-24, walk-4, kaitpw called the sentence “much much better than word.” The document word opens its picker in place. The desk (Ctrl+.) and the Find's palette stay (“you killed it with those”). The Find keeps the kit's two-pixel focus ring. [Shell surface rules](../../design/SURFACE-PHILOSOPHY.md#shell).
- 2026-11-24, Neon leads every route with its typefaces, colors, shadows, desk card placement and interactions. The pane uses the kit ear flush to either corner. A corner press opens only the pane it names.
- 2026-11-24, Drop Start (“DROP IT!”). The first edit starts Work through its admitted Place and document fence. Undo, Stop and Write still apply.
- 2026-11-24, “Notifications are non-negotiable.” A delivered revision stays unread until the person opens it. Notice snooze is gone. Pea thread snooze stays.
- 2026-11-24, Versions is deferred. Its page shows the sidings drawing, with the document main line and Pea's sidings, while version data is owed.
- 2026-11-27, the Timeline's Pea lane is not optional at the T3 engine flip. kaitpw: "no, pea lane non negotiable." An empty Pea lane blocks the merge of `crusade/t3-engine`.
- 2026-11-27, model version history is shared by everyone on the central, at the project tier. kaitpw: "yes everyone at project tier." A history kept on one machine does not meet this.
- 2026-11-27, T3's store is the one record of Pea threads and runs, and Pe keeps no second record of them. kaitpw: "i never want 2 SoTs if it can b avoided, no matter how hard the lift." A Pe-side copy is allowed only as spike scaffolding.
- 2026-11-27, one chronicle with scoped reads may supersede [ADR 0034](../../adr/0034-timeline-per-work-places-on-host.md) (kaitpw: "yes for sure"). Work stays the unit of undo. The superseding ADR is written when the shape is chosen.
- 2026-11-27, reopened: the routes ledger line of 2026-11-09, "Timeline entries carry no thread id". kaitpw: "it also makes no sense to me." A Timeline entry may name its thread and run.
- 2026-11-28 (kaitpw: "agree with u 1-3+ 6"): chronology shape. Each kind of fact has one owner and the Timeline stores nothing: T3 owns threads and runs, the host owns one sequence of host facts, a project-tier model version graph holds versions, a private user-tier activity record feeds time entries. Views join by run id, action id and version id; clock time is display only. kaitpw on "unify": "it was more a note abt single sot for everythgin, and centralizing all the sots that we personally control so that we dont have to recreate the identity/time/provenance spinne everywhere".
- 2026-11-28, chronology shape drafted as [ADR 0061](../../adr/0061-each-fact-has-one-owner-the-timeline-is-a-view.md), status proposed until the owner accepts it.
- 2026-11-28: inside the host, one sequence written once, not separate stores. Evidence: `.artifacts/runs/chronology-spike-20261127/fold-output.txt` counts 27 actions in both the host log and the action journal.
- 2026-11-28: the first record to build is the model version record at synchronize. The activity recorder is rebuilt on host-owned document open and close facts; `t3/activity-tray-occam` stays unlanded.
- 2026-11-28 (kaitpw: "i'd rather move towards clean arch then get stuff merged quicker"): the `crusade/t3-engine` merge waits on the Pea lane reading T3's wire and on `recordSessionRuns` leaving.
- 2026-11-28 (kaitpw: "I dont actually care about having work history, and in fact id rather not have it in full force for now"): no Work history is added for the Timeline. Open: digest retention (`SyncDigestStore.cs:159` drops earlier versions on compaction). kaitpw, 2026-11-28: "this behavior needs reexaminataion once it gets traffic. but we have no data to decide with now. and we cant let the data grow infinitely either".
- 2026-11-28, limit on the spike: its machine is a developer's (kaitpw: "concurrent and consecutie revit sessions that almost never sync"), and the sync digest landed hours before it ran. Its "0 synchronizes" says nothing about a designer's machine.
- 2026-11-28: Only workshared models get model versions, for now. kaitpw: "versions only for workshared (for now at least)". ADR 0061 rule 4.
- 2026-11-28: Remote `pea_turn` telemetry is dropped. kaitpw: "we can lose pea_turn (ill be using an llm gateway for my own company quite soon".
- 2026-11-28: The openId cutover (address by key, act by key and fence, no openId outside the fence) lands on `crusade/t3-engine` so everything reaches main at once. kaitpw: "I'd say we land it on the branch so everything hits main all at once."
- 2026-11-29: ADR 0061 is accepted by kaitpw ("adr looks good, except") with decision 5 revised: the digest and any compare cover physical model elements only. kaitpw: "i dont see why we'd care about the digest accomodating anything that is not a physical modeled element. i saw whispers too of similar instances where it seemed like we were accomating edge cases that dont matter." Whether a compare may trust Revit's element version GUID among physical elements is open until a connected neighbour's GUID change is checked against its geometry.
- 2026-11-29: the document-act fence gets one authority on the Revit thread, modeled in TLA+ first (refining the SDK's `docs/models/DocFenceContract.tla`), before code: replay by request id, resolve the key to one document, compare the fence, begin the attempt, recheck on each later script callback. Host checks are early refusals only; a key held by two Revit processes is best effort and recorded as such. kaitpw: "yes to chronology option a and modeled-first" (lane-map thread). Evidence: three sealed reviews of `chrono/openid-cutover` found 9, 8 and 6 defects, each a race between host-side copies of the check.

- 2026-11-24, `crusade/host-kernel` Wave 2 closed three shell edges, each with a failing test (table row in [ARCHITECTURE.md, Host kernel laws](../../ARCHITECTURE.md#host-kernel-laws)): `useTargetReader` has no `?? resolveTarget` fallback and answers `checking` outside a frame ([kernel-scope.ts:29](../../../ts/apps/web/src/shell/kernel-scope.ts#L29)); `attachLeaseChild` answers detach, `undefined` or `null`, and `routeLeaseBound` is deleted ([contributions.ts:266](../../../ts/apps/web/src/shell/contributions.ts#L266)). The Places policy moved to `places-navigation.tsx`; that is a relocation, recorded in the [host ledger](../host/LEDGER.md).

- 2026-11-30, Places have one store ([ADR 0063](../../adr/0063-a-place-is-a-host-record-the-address-names-it.md); owner's rulings in `.artifacts/runs/place-rebuild-20261130/BRIEF.md`, model `ts/tools/kernel-tla/models/PlaceStore.tla`):
  - A Place (one tool on one document) is a host record, and its fields are stored on the host as typed fields, not a web-address string.
  - The address names the Place: `?place=<id>` plus the window key `thread`. It is never compared with the record and never saved.
  - A link with fields (pasted, bookmarked, sent, or from Pea or a Page) is an opener: one host act opens a Place or finds the one it names. A live `?place=` wins over any fields.
  - Copy link (Ctrl+L) builds a sendable link from the Place's stored fields, not `location.href`.
  - No per-document remembered values ("parks"). Moving a Place to another document resets its document-bound fields. Old records are dropped, not migrated.
  - A field change is not a history entry; Back and Forward switch which Place is shown and never change a Place. kaitpw: "the subject is more like a view, not an action." Undo, if wanted, belongs on the host.
  - A reload with an edit in flight may lose that edit without saying so.
  - Document keys stay path-based (ADR 0060). The host owns the Save As rename, and its record is the only store renamed.
  - Pea works with no browser window: `view.open` and `view.set` are host acts (`open-place`, `patch-place`); an open window only draws the result.
- 2026-12-01, builder's readings of those rulings after the non-author review (no owner quote; `.artifacts/runs/place-rebuild-20261130/REPORT.md`):
  - Superseded by the field navigation rule below. An opener never changes a Place that stands. It shows the newest Place on its binding holding every field the link names, or seeds a new Place with them, as `PlaceStore.tla` models. A proposal's "keep" is a patch of only the fields that differ.
  - Each stored field must decode by its route's declaration; an undeclared name is refused, so Pea's `view.set` cannot save text a page would not read ([place-acts.ts](../../../ts/packages/agent-contracts/src/place-acts.ts), `canonicalPlace`). Superseded 2026-12-01: fields are stored as values, checked by their schemas (below).
- 2026-12-01, kaitpw approved the Place follow-ups (`.artifacts/runs/place-followups-20261201/BRIEF.md`; [ADR 0063](../../adr/0063-a-place-is-a-host-record-the-address-names-it.md) rules 1, 5, 6, 7):
  - A Place stores real values: a number is a number, an enum its bare string, a structured value its object. Pea's `view.open` and `view.set` take and answer with values. No migration; unreadable rows are dropped.
  - A link has one spelling per type, used only at the link edge: text for strings and enums, digits for numbers, `true`/`false` for booleans, JSON for structured values. The generated address table uses the same per-type codecs as hand-declared routes ([route-field.ts](../../../ts/packages/agent-contracts/src/route-field.ts), `codecOf`). The guessing decoders are deleted.
  - Window-key moves (`facing`, `desk`, `shell`, a recorded point) replace the history entry. Back and Forward switch Places only.
  - A Place on no document holds no document-owned field; the host refuses one, as `PlaceStore.tla` already stated (`accept_pinless`). Fixtures name a document instead.
  - A Pod's document-owned fields reset on a move, as a builtin's do: one declaration (a field's `target`) feeds both the address table and a Pod's admitted graph.
  - Places stay shared and have no owner: Pea in any conversation may change any Place, because a Place is the shared world the person and Pea both work in. No owner check on `view.set`.

- 2026-12-01, field navigation fix: the route declares its Place policy. Settings keeps one Place. Other tools bind Places by route, document, Work, and the declared subject where applicable (Pod member or Page). An opener updates the newest Place in its binding with the named fields, including explicit defaults. ?Open another Place? duplicates the selected tab where allowed. Home and Pea open outside the tool tabs. Selecting a Place uses its ID. Resuming Work specifically follows its saved Work identity and retains its fields. Startup prunes invalid rows against complete declarations. Every create, including Duplicate, names one request and a random in-memory host start. The host issues increasing tickets for each start and keeps receipts within the most recent 512 issued tickets. An unused ticket in that window may arrive out of order. Issuing a 513th ticket before any are used retires the oldest unused ticket. Its refusal offers **Open again**. Every deferred navigation belongs to the visit that started it. A definitively refused first send can renew its ticket under the same request ID. An unconfirmed create after refusal offers Open again as a new act. Chrome browser and installed-window history were driven against source. The Revit pane was compile-checked only. [Place acts](../../../ts/packages/agent-contracts/src/place-acts.ts) · [History model](../../../ts/tools/kernel-tla/models/PlaceHistory.tla)

- 2026-12-02, the app never traverses history. A closed Page entry is replaced in place with the latest tab or chat.

## Tried & rejected

- 2026-12-19, built-in time entries without Pea: a rule-based drafting engine, a draft, accept and deliver state machine with its own storage, a 1,280-line editing screen and plumbing that kept activity out of Pea's context, about 5,000 production lines. It followed from a ruling that recorded activity may never enter a model conversation, which the owner reversed. Deleted in `cut/time` (−6,612 lines) before 0.7.45.

- 2026-11-30, a Place link stored on the host beside per-document parks, with the address projecting the row and seeding entry (`t3/desk-b-retarget-rebase-main`, paused at `5239789d`). Two stores of one Place's fields kept looping through reviews 3-5; replaced by one host record and an address that only names it.

- 2026-11-23, S7b round 1: a frame rail passed by props to the frame's own splits only, with `null` for no rail. The protoui re-port (6fd9ed6f) needed four frame-local patches, rails stayed in route-owned splits (Rulings, Threads), and a null rail that reached a route split would leave its panes unreachable. Replaced by the `PaneRailFrame` context. Evidence in `.artifacts/runs/shell-crusade-20261122/wave/6.md` (Round 2).

## Owed
- 2026-12-19, the activity record is unproven on a real day (0.7.45 close-out). Pea's time-entry answer was never driven on the installed product, the diagnostics export was never compared span for span with the recorded rows, and lock and unlock need a person at the machine. One real designer day covers all three.
- 2026-12-24, Bluebeam activity outside a Studio session is not read. Probed and not built: the page box of the foreground Revu window answers the active page through Windows UI Automation (read `1 of 18`, then `7 of 18` after a jump), and a local PDF carries each markup's type, page, author and modified time. Unproven: a second Revu major version, a session database mid-write, and a machine with many sessions.
- 2026-12-24, Chat rows depend on Google's unpublished web API and page markup (array positions in `list_topics`, the `SMqcke` token and `S06Grb` account id in `WIZ_global_data`, `data-group-id` list items); a Google change stops new rows without an error a person sees, and `coverage.chat.syncedMs` going stale is the only signal. Unproven or missing: the Host's timer end to end (the proof called the same function from a script against the running relay), replies inside a space thread beyond what `list_topics` returns, a conversation with more than 500 topics in the window (`truncated` is computed and dropped), conversations the sidebar has not listed, more than one Google account, a signed-out browser, message text on demand, and retention (rows are never deleted).
- 2026-12-19, the diagnostics export rewrites the whole activity record every 5 minutes, up to about 12 MB (reported by the 0.7.45 run as `T1-size`; not re-read in code).
- 2026-12-19, owner: a lane of p3 resource readings over time in the activity band, for debugging and data collection on coworker machines. Nice to have, never a gate.
- 2026-12-01, an agent opening Pods can lose a race with the web's own Places write: Pods shows "This tool didn't open." with "Places update refused (stale-basis)" ([place-acts.ts](../../../ts/packages/agent-contracts/src/place-acts.ts), `added`). Seen once in three runs of the `real conversation Work cutover` journey on main `726dee88`; evidence `.artifacts/runs/browser-20261201-route-launch/20261023-1796105681293/failure.png`. Cause not yet found.
- Pea lane: merged into `crusade/t3-engine` 2026-11-28 (fast-forward to `dfcf3539`, not pushed); it feeds the lane from T3's wire and deletes `recordSessionRuns`. Handoff: `.artifacts/handoffs/t3-engine-20261127.md`.
- openId cutover: done on `chrono/openid-cutover` at `cd25a089`, merged into `crusade/t3-engine` at `0f846ddc` by its owner 2026-11-29, not pushed. Addresses carry the DocumentKey; acts carry key and fence; the fence order has one authority on the Revit thread per `ts/tools/kernel-tla/models/FenceAuthority.tla`. Host 1,693 and the fast gate green with no retries; the web suite's intermittent `route-panes` failures also occur on `crusade/t3-engine` alone. Still owed: the SDK gaps in the spatial ledger (`expectDoc` takes only an open id; `DocRoutes.cs:659` begins before validation), and a live reopen and Save As drive on a running host. Census and reviews: `.artifacts/runs/openid-census-20261128/`, `.artifacts/runs/openid-cutover-review-20261128/`.

- Product names guard, `ts/tests/repo-guards/src/product-names.baseline.json:106`. The guard found a stale allowance for `chrome-settings.test.tsx` after checking the repaired scene sources. That test is outside this cleanup and the product-names guard has no tighten command.

- 2026-11-24, sole-target retention still has a second owner. `useKernelRouteTarget` calls `readSoleTarget` with its own `lastInventory` and `lastSole` refs ([kernel-scope.ts:61](../../../ts/apps/web/src/shell/kernel-scope.ts#L61)) beside the kernel frame. Feeding them into the frame during render was tried and stopped: `useOwned` returns cached readings for a hidden route, so a hidden route could overwrite a newer observation. The fix needs an observation source that does not depend on route activity: the frame subscribes to Machine and Inventory once for the life of `ShellKernelRoot`, takes versioned observations with incarnation and freshness, and clears the retained sole target on an authoritative close or a change of incarnation. Pins and seeds stay out of retention.
- 2026-11-24, the contribution lease keeps retire and load-failure paths that no production caller reaches ([contributions.ts:36](../../../ts/apps/web/src/shell/contributions.ts#L36); checked only in `ContributionLease.tla` and its trace). They stay as the declared Pod-unload seam (C9, the 2026-11-23 ruling above). Delete this line when a Pod is admitted through the lease, or delete the paths if Pods take another door.
- Revisit what the dock should show at widths that fit only Pea or only the tool.
- Round 1 verdict table (variants A to E on `protoui/app-shell`, evidence `.artifacts/runs/shell-protoui-r1/`).
- The next crusade, the Pea seam. It starts from `Pe.Tools/.artifacts/runs/shell-crusade-20261122/plan-check/F-pea-seam.md`:
  - the host folds harness output into one append-only session-event log;
  - `AgentHandle {send, cancel, fork}` becomes host acts with declared read sets;
  - `useWorkbench()` leaves the Pea code.

  The parked T3-core port's gaps (replay, attachments and context, receipt attribution, thread lifecycle) belong to that adapter.
- After the crusade, the Pod contribution path (owner, 2026-11-22: "agree with after ... strategize for posterities sake"):
  - reopen ADR 0045 (pages-only Pod UI);
  - freeze a Pod-facing contract, versioned separately from the kernel;
  - spike one Pod that registers one pane and one host read through S6's lease, and measure its friction against a Page doing the same job.

  S6's contract is already required to be decodable from a boundary (the shell crusade map's S6 row, `docs/features/shell/MAP.md` at 619e9bdd).
- A TLA+ model of the pe-revit SDK itself. kaitpw: "eventually I want the sdk itself to be modeled". It starts from the SDK document identity work: `DocumentKey`, open instances, and `OpAttempt`.
- Whether ADR 0035 (two chrome layers) and the 2026-11-02 ruling (Situation band in the app bar) survive the rebuild. Round 1 variants may break both.
- After landing, rebuild Timeline on `ts/apps/web/src/prototypes/shell/d-timeline/` at `protoui/app-shell`. Read `work.timeline` for Work, Pea and Machine lanes. Give every event a hoverable mark on the log scale.
- After landing, fan the Place stack on hover so every page title shows. Keep the full-page silhouettes and move the foreground tool if needed. Try shrinking the tool to reveal the tabs if the fan cannot show every title.
- After landing, rework the control panel's index tabs. The owner rejected how they read on walk-4.
- After the Pea seam, fold Pea into upright thread cards in the foreground of the desk. Replace the collapsed Pea corner.
- Ask the owner before changing seen or delivered. The owner has a notification idea that builds on equating them and depends on a substrate still owed.
- S7b ceiling, UNPROVEN on main. `frame/solve.ts` still counts a rail width for a folded side whose rail is in a corner, so the desk folds a few pixels early. Evidence in `.artifacts/runs/shell-crusade-20261122/wave/6.md` (For the next implementor).
- PURGE-23 (introduced by the shell crusade). `chat/composer.tsx` consumes its arrival latch before its `requestAnimationFrame` fires, so a composer first mounted inside a hidden Activity, or unmounted before the frame, loses its once-per-mount arrival focus. The J4 witness covers visible-then-reshown only. Decide whether a hidden-first mount defers consumption to its first show. Evidence in `.artifacts/runs/shell-crusade-20261122/BACKLOG.md (PURGE-23)`.
- W5-TARGET-READER-FIXTURES (test setup). Render kernel-journeys-focus, typed-shell-findings, typed-shell-two-documents, dock-chat-reading, route-panes and `chat/scope.test.ts` inside `ShellKernelRoot`, then delete the no-kernel fallbacks `readShellTarget` and `readDraftTarget` (`shell/kernel.ts:78`, `:119`) and their branch in `shell/kernel-root.tsx:111`. Oracles stay the same. Evidence in `.artifacts/runs/shell-crusade-20261122/wave/5.md` (C4).
