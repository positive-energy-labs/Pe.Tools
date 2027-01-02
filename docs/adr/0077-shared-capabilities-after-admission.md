# 0077. Shared capabilities after admission

Accepted by the owner on 2026-12-21.

## Context

A Page needed separate credentials and routes because it could otherwise release a person's hold. A script aimed at one document had its deliberate commits in another rolled back. Neither mechanism contains arbitrary local code. Both make the same operation behave differently depending on how someone starts it.

## Decision

This decision supersedes the caller, grant, consent, hold, undo and script confinement policies in [0017](0017-caller-identity-and-the-head-grant.md), [0024](0024-root-run-consent-and-shared-work.md), [0027](0027-one-route-one-subject-one-consent.md), [0036](0036-harness-tools-are-ungated.md), [0038](0038-consent-is-a-notice-three-guards-on-project-documents.md), [0044](0044-a-script-run-is-fenced-to-its-target-document.md) and [0052](0052-no-guard-on-sending-outward.md). Unrelated decisions stand, including route subjects and selection, shared Work, causal run identity, journal ownership, ungated harness tools and outward-send notices. Native shell effects remain outside host receipts and Stop.

- **Admit once.** Keep local machine trust, authenticated remote owners, read-only remote non-owners, guest refusal (403), revocable external MCP pairing, writer checks, Host and same-origin checks, and local-only administration. Service tokens work only for `/admin/shutdown` and `/admin/window`. Preserve checkout versus installed runtime identity (`x-pe-runtime-service`) and SDK session custody.
- **Share capabilities.** Within that admission, people, Pea threads, Pages and paired devices share discovery, conversations, receipts, plans and actions. Installing or opening a Pod suffices. Identity determines attribution, targeting and per-author Work undo. A person's undo no longer includes Pea's edits. Conflicting edits still block undo.
- **Remove holds.** Pea, Pages and paired devices may synchronize, save over or discard project state. Guide Pea's judgment in the prompt. Keep explicit `keep` or `discard`, Stop and cancellation even from immutable History. Synchronize stays separate from Apply, as in [0075](0075-design-alternatives-and-rehearsals.md).
- **Use [same-origin Pages](0062-a-page-is-a-tool-its-document-is-in-its-address.md).** This replaces the original rules 2, 3 and 7. A same-origin iframe carries `?target=<docKey>`. `pe.js` uses built-in host endpoints. `x-pe-page` names the slug for attribution. Refusing `aps.auth.token` with that header catches mistakes only. Preserve document fences, Page needs, logs, explicit selection and Revit's active-document behavior under [0068](0068-post-foundation-refinements.md). Check focus return against the window origin and pass strip or pane `surface` and `session` directly.
- **Let scripts own native transactions** across documents, without permission modes, static policy or sibling rollback. Author offline and read without a transaction. Use `Transact` for one edit or `TransactGroup` for grouped rollback. An explicit `rollback: true` preview covers the target document only. Observe actual outcomes. Keep `duct-heal`, `duct-assign-fan` and `placement-commit` on `TransactRead` for documents satisfying `!IsWorkshared && !IsReadOnly && !IsModifiable`. Replace automatic acquisition and rehearsal workers with explicit `instances.open` using `copy: true` with `into.start` in a second Revit. A detached copy can still be workshared.

## Consequences

Same-origin Pages can access app storage. Rollback cannot promise to release borrowed elements. Preserve distinct rehearsal evidence and report uncertain restoration. Keep unattended dialog suppression, native failure handling, central reachability and physical model checks. Preserve SQLite WAL, revision and file hash compare-and-swap, fresh `DocumentMark` and `openFence` evidence, chained review, single-use plans, action ID reuse detection and crash recovery. Diagnostics must include useful logs and exclude credentials.

Keep `pe.state()` and `PageState` intact until Pod parity Track B migrates all four examples to `pe.work()` and `pe.settings()` and removes the old state path atomically.

Verify admission, Page actions, Stop and undo across restart with the built host, Chromium and SQLite. Prove native effects, rollback, rehearsal refusal, WebView targeting and support archive contents on Windows with controlled Revit and disposable models.

## Amended 2027-01-02, kaitpw

The owner: the code "always felt like ceremony", and any device signed in to their own Tailscale account should reach Revit. They accept that any program on those devices can then drive it. Codes stay for everyone else and for read-only access.

- **The owner is the Revit machine's own Tailscale account.** With sharing on, an untagged device whose Tailscale user is the one this machine is signed in as opens `/pe/mcp` with full access and no code. A tagged Revit machine has no owner, so everyone needs a code.
- **Only Tailscale Serve can vouch for a device.** The Host mounts `/pe/mcp` in Serve on a local path that holds a random secret, made anew each time the Host starts. Identity headers count only on that path. The same headers sent to the local port or through another proxy count for nothing, because Serve is the only sender that knows the path. A program already running on the Revit machine can read Serve's configuration, but it has local trust without it.
- **Every check must agree.** Serve's login, Tailscale's own answer about the sending address, the machine's own name as the requested host, and the absence of a tag and of a Funnel mark. Tailscale's answer is kept for ten minutes. If Tailscale cannot answer, the device is treated as a stranger for 15 seconds and is asked for a code.
- **A web page never counts as the owner.** A browser on an owner's device carries the same Tailscale identity, so any request with `Origin` or `Sec-Fetch-Site` is refused. Under DNS rebinding Serve has no certificate for the foreign name, and the host check refuses it too.
- **Funnel turns sharing off.** If port 443 is open to the internet, the Host withdraws its address and says so. It does the same for any other reason it cannot share.
- **Nothing but `/pe/mcp` opens.** Pages, `/pe/share` and `/admin` do not accept the owner's device. Local-only administration stays on the loopback. The router matches paths exactly, because a looser match let other spellings of `/pe/share` past that check.
- **A presented token is judged alone.** Revoking a code therefore works on an owner's device too.
- **The owner's devices are told there is no sign-in.** Codex starts a sign-in whenever it finds OAuth metadata, even when the server would let it in, so that metadata answers 404 to them.
- **Only our own Serve routes change.** The Host records the routes it made in `tailnet-serve.json`, so it can remove them after a crash or on another port. If another program holds the home address, only `/pe/mcp` is shared. The owner's devices still work, but codes do not.

The Host now runs Serve itself, which removes the restart. T3's own Serve switch stays off. Anyone who had sharing on before this change gets the new rule on update.
