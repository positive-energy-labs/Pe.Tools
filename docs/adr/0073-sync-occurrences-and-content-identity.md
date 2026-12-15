# 0073: A synchronize has its own identity even when content repeats or capture fails

Status: accepted · Date: 2026-12-15
Revises decisions 4–6 of [ADR 0061](0061-each-fact-has-one-owner-the-timeline-is-a-view.md).

## Context

Two workshared locals can agree on the physical rows while differing in document keys, paths, save counts and numeric element IDs. A synchronize can import changes without a local edit. It can also fail, be cancelled or succeed without a usable capture. Hashing the compressed local file conflates these questions and makes repeated identical observations disappear.

## Decision

1. Revit assigns each observed native occurrence a UUID. It records the native outcome independently of the capture outcome and hands the immutable record to the host. The host commits that ID and its feed entry in one SQLite transaction. Inventory arrival, departure and movement remain separate observations. A synchronizer identifies who synchronized. Edit authorship remains unknown. Only witnessed SDK request IDs join to receipts.
2. A saved physical sync capture has a SHA-256 content ID over the `physical-v1` domain and the ordinally sorted unique IDs, version stamps and optional model bounds in feet. Local metadata, document version, source and numeric IDs stay outside that hash. A separate SHA-256 addresses the compressed bytes with local diagnostics. Verify those bytes on reuse and read. Explicit all-element diagnostic comparisons retain nonphysical subjects such as levels. Reject mixed scopes.
3. Start each new change record with an unknown interval. Only a successful retained capture advances the baseline. Record skips, gaps and errors. A missing capture cannot silently select another version. No observed order establishes a parent.
4. Bound the local handoff to 1,024 occurrences of at most 128 KiB each and drain four outstanding writes on detach. Retain at most 64 snapshots and 256 MiB per source. Separately retain eight self-contained default corridor inputs of at most 32 MiB each outside disposable caches. Replay verifies the receipt and rules and preserves missing coverage.

## Consequences

A version comparison describes observed differences. It cannot establish geometry equality, ancestry or who changed a model. The first sync after a pause can retain a useful snapshot while reporting incomplete change coverage. Normal shutdown may wait for storage. A crash before publication, disk failure or expiry can leave gaps. History is local and bounded. A historical corridor replay has no authority to edit a live document.
