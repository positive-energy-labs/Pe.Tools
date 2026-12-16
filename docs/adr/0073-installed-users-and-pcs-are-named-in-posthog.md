# 0073. Name installed Windows accounts and PCs in PostHog

Accepted 2026-12-16 by kaitpw. This decision supersedes the restrictions on usernames,
hostnames and person profiles in [ADR 0018](0018-receipt-spine-and-telemetry-export.md).
It also permits durable delivery specifically for diagnostic update outcomes.

## Context

Coworkers need support when an update fails or takes too long. An opaque installation ID
alone leaves support guessing which computer needs attention.

## Decision

1. The installed host reads `machine_name` and `windows_user` once from the operating system.
2. The host adds both to each event and sets the PostHog profile name to
   `<windows_user> on <machine_name>`. Keep `install_id` as the distinct ID for continuity.
3. Only `withPerson` in `ts/apps/host/src/receipt-export.ts` sets identity after filtering
   event fields. Discard caller-supplied names, `$set` and `$set_once`.
4. Development hosts and hosts without valid OS names send no names and disable profile
   processing. An OS lookup failure must never block startup or export.
5. Slow, failed, refused and warning outcomes may persist a pending delivery key alongside
   the receipt. Each retry uses the original request UUID and the current field allowlist.

## Consequences

Each installation has its own profile. A person using two PCs has two profiles.
The [collection disclosure](../OBSERVABILITY.md#what-pe-tools-collects) describes the
personal data and content exclusions. Revisit this decision before distributing outside
the firm or introducing an opt-out.
