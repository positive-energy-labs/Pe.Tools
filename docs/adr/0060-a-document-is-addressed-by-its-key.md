# 0060: A document is addressed by its key, and state follows the open lifetime

Date 2026-11-23. Status accepted. Written by the root of the shell crusade from two sealed drafts, one from the SDK side and one from the consumer side, which reached the same split independently (`.artifacts/runs/shell-crusade-20261122/identity/`). The owner's words: "stable document keys, rather than the temporary openIds that I absolutely hate", and on lineage, "do the occam choice".

## Context

URLs, Work, Places tabs, thread heads and mentions were keyed by openId or session, which dies on every reopen. The SDK keyed workshared documents by their central path, so two locals of one central collided, and `Find` took the first match. The unsaved key embedded the openId, the cloud key omitted the region, and `OpAttempt` re-derived the key from the live openId, so a retry after Save As answered `Conflict`. Pea does routine work on detached and saved-as copies, so a re-key is an everyday act, not an edge case.

## Decision

- `DocumentKey` is one opaque string minted by the SDK. TypeScript never parses or derives it, and two keys are equal only when the strings are equal. Cloud: `{kind}:cloud:{region}:{projectGuid}:{modelGuid}`. Saved file: `{kind}:file:{canon(PathName)}`, so two locals of one central differ, and `centralPath` is metadata only. Unsaved or freshly detached: `{kind}:unsaved:{draftId}`, a fresh UUID that is never the openId.
- An address (URL, Place, Work key, tab, mention, read) carries the key only. An act that mutates or needs one exact lifetime also carries `OpenFence (incarnationId, openId, keyEpoch)`, and a fence never goes into an address. The host refuses `document-closed`, `ambiguous` (never first match) or `stale-fence`, on the Revit thread before any effect; when a caller supplies an explicit `session` tiebreaker, the match narrows to that session before checking ambiguity and fails closed (`document-closed` / `stale-fence`) if that session closes or restarts without falling back to another session. A reopen mints a new fence, so earlier fences are refused while every address still works.
- Every re-key emits one SDK `DocumentLineageEvent` (`save-as`, `detach` or `clone`). State follows the open lifetime: only a Save As moves state from `fromKey` to `toKey`, in one transaction. A detach or a clone starts a new lifetime with empty state, and the source keeps its own. The host applies a lineage event in the same commit that ingests the roster snapshot that carries it, so no cut shows `toKey` before its move is done. Sent mentions and receipts never move; a mention resolves through lineage when it is read.
- `OpAttempt` digests the caller's `(opKey, targetDocumentKey, canonicalPayload)` and never re-derives the key, so a retry replays after an in-place Save As.

## Consequences

Records keyed the old way were dropped at the cutover, with no migration (the repo-wide no-legacy ruling). The SDK beta.226 proved witnesses 1 to 7 on controlled Revit (two locals of one central, detach, UI detach, Save As with stale-fence refusal and replay, clone, cloud key across a cold restart, same-file reopen and `EditFamily`), in `.artifacts/runs/shell-crusade-20261122/sdk-adopt.md`. A mapped drive and its UNC alias of one file are UNPROVEN to yield one key. A host decoder that reads the SDK wire must follow the SDK contract (host ledger, SDK-CLI-FENCE-CASING).
