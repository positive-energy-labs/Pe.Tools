# 0052. Outward sends

Accepted 2026-11-17. [ADR 0077](0077-shared-capabilities-after-admission.md) supersedes the project document policy.

## Context

In installed 0.7.33, confirming twice sent the same page to LlamaCloud twice and both records stayed running.

## Decision

Send directly and show one notice naming the file and destination. The inference provider receives content Pea reads.

## Consequences

Keep send outcomes and unknown delivery visible. A notice cannot establish successful delivery.
