# 0018. Receipts and diagnostic delivery

Accepted 2026-10-13. The owner’s 2026-12-22 support and delivery decision supersedes the earlier export requirements, including deferred delivery in ADRs 0019 and 0073 and activity export in ADR 0076.

## Context

Support needs useful product logs when a machine is offline. Analytics can lose events. A command receipt must survive independently of delivery.

## Decision

1. ActionJournal and SDK receipts own outcomes. Neither a click, an HTTP response nor telemetry proves a mutation.
2. Send telemetry and feedback directly to PostHog on a best-effort basis. Drop offline events. Keep no delivery outbox, browser retry or opaque ID mapping.
3. The support ZIP collects the named failure records that debugging needs: product logs, SDK update and session records (command responses in them can contain model data), installer logs, Windows installer and crash events, journal summaries and add-in manifest names (owner, 2026-12-23). Exclude credentials, sign-in stores, screenshots, raw journals and private activity logs, and mask recognizable tokens on a best-effort basis. Walk no state tree it does not name.
4. Keep model content, raw logs, credentials and personal window titles out of automatic telemetry. [ADR 0073](0073-installed-users-and-pcs-are-named-in-posthog.md) covers installed account and machine names.
5. Explicit UI feedback and [agent feedback](0019-agents-report-on-their-own-tooling.md) can include user-supplied content.
6. **Dev lane.** Lane selects configuration before keys are read: dev emits only with the explicit preferences key and never falls back to the installed manifest key.
7. **Installed CLI.** The installed SDK CLI shim ships self-contained, so no machine needs a .NET runtime for update checks.

## Consequences

Missing telemetry is a gap. Use the local receipt for recovery and inspect the support ZIP before sharing it.
