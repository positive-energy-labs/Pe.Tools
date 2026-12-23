# 0024. Shared Work and causal run identity

[ADR 0077](0077-shared-capabilities-after-admission.md) supersedes run consent. The following decisions stand.

## Context

A delayed tool invocation could be attributed to a later turn if it looked up the current run at dispatch.

## Decision

Bind each invocation to its original run. Explicitly delegated descendants share the root run. Independent and scheduled tasks have separate runs. People and Pea edit the same Work using expected revisions. The host owns attribution, observation, readback and retirement.

## Consequences

ActionJournal records intent and consumed inputs. Recheck freshness before effects and recover unknown outcomes before retry. Completion closes new admission and lets admitted work finish. Stop blocks queued work and requests cancellation of dispatched work. Committed effects can remain.
