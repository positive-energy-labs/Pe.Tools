# 0065 Reset only rejected host state

Date 2026-12-01. Accepted. The owner's greenfield ruling supersedes the set-aside and notice provisions of [ADR 0039](0039-two-failure-policies-by-class.md), [ADR 0042](0042-handles-host-timeline-honest-answers.md), [ADR 0056](0056-recover-stored-state-without-manual-file-deletion.md), and [ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md). The model write safeguard in [ADR 0057](0057-an-unreadable-model-record-may-be-overwritten.md) still keeps prior model bytes. Its kept location goes to the Revit log.

## Context

Obsolete state stopped startup when a pending Work move failed to decode. Preserving every obsolete format and publishing a recovery notice added machinery to a product that can reopen from current defaults. A file that could not be read provides no evidence that its format is obsolete.

## Decision

- Decode machine-owned files using the current schema. A read failure returns `unavailable` and leaves the file intact. An observed decode failure resets the still-matching file to the current empty value, or removes it when absence is the empty value. The host logs the path and reason once. It creates no migration, backup copy, or user notice for the reset.
- Row logs skip invalid rows and keep decodable rows with their original IDs and sequence numbers. Whole-log reset requires zero current rows, including a journal whose header admits no current epoch. Replay safeguards and sequence watermarks still apply.
- Credentials and sign-in tokens stay in place on I/O, decode, or decryption failure. An affected sign-in needs attention. Authored data and valid run output retain their prior-byte write safeguards.
- The same Work policy covers drafts, pending moves, and landed markers. A failed current decoder clears that Work under this ruling. A read failure leaves it unavailable.

## Consequences

Valid state survives a locked or denied read. Good history survives a torn append. The host compares the observed bytes and file identity immediately before repair inside its single-writer local state boundary.
