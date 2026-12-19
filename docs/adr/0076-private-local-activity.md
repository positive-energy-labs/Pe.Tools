# 0076. The installed pilot records activity locally until the person stops it

2026-12-19 · Pilot decision

## Context

A designer can save a model seconds after opening it or leave it open all weekend. Neither event tells us how long the person used Revit. A useful daily review needs intervals with evidence of attention and visible gaps where evidence ran out.

This decision replaces the unshipped Tray experiment's no-duration rule and any assumed opt-in default for the pilot. [ADR 0061](0061-each-fact-has-one-owner-the-timeline-is-a-view.md) specifies private ownership, bounded storage and honest ends. It does not specify a consent default. Those three requirements still apply.

## Decision

The installed Tray starts recording by default. Its tooltip shows the state. Its menu discloses window titles and lets the person stop or resume. Stopping writes a pause preference under the local product root and leaves existing history intact. An unreadable preference pauses recording. A failed write warns that the pause may last only for this session. The dev Tray does no sampling.

Every five seconds and at session switches, the Tray observes the foreground process and up to 512 characters of its window title, or reports idle after five minutes without input, lock or unavailable evidence. It sends escaped observations over the existing local pipe. Only the Host persists them. The private `pe.db` namespace `private_activity` retains at most 50,000 spans and Revit focus events combined. Each insert evicts excess oldest rows in the same transaction. The internal reader omits titles. No title belongs in receipts, diagnostics, feeds, agent context, time entries or PostHog.

The Tray sends the time of the last Windows input with foreground and idle samples. A foreground span begins at the first observation of that window and extends only through input confirmed while the same window remains in view. The Host leaves the tail after the last input unsettled. It discards a window seen entirely during that tail when the foreground changes. A stop or lock cannot add time to it.

Five minutes is the delay before confirming idle. The idle span reaches back to the last input, even if window titles or applications changed during the break. It stops at the start of continuous observation after a lock, pause, missing sequence, invalid sample, unavailable desktop, backwards clock, interval over twelve seconds or restart. Idle and lock exclude attention. An unfinished span stays unknown at its last evidence. No read extends time to the present.

Revit supplies active document and view changes as private instants. The admitted process ID and creation time must both match the recent foreground sample. These instants cannot establish human input or extend an interval. Saving, changing a document key, synchronizing and closing are independent document facts and continue during a pause or while another application is in front. The Host records when it first sees an opening. Only a tracker close confirms closure. Synchronization retains the [occurrence UUID](0074-model-knowledge.md) and Revit time across delayed import.

For activity reads the Host trusts the local machine under [ADR 0017, rule 1](0017-caller-identity-and-the-head-grant.md). It checks direct loopback on every request. Its terminal context grants activity access only when no other principal is verified. The Host requests owner-only permissions when creating the terminal file (mode `0600` on POSIX). The browser session has no OS account binding. Any process on the machine that can reach the Host can obtain that cookie through direct navigation.

## Consequences

An overloaded pipe, unavailable Host or abrupt exit can lose observations. Missing evidence stays missing. Agent requests, document presence and process exit cannot establish human work. The row cap gives no fixed number of days. Local titles can contain sensitive text, so access to the user's database also grants access to that text. Pilot verification needs a designer's actual day, including gaps and a restart while paused.

Neither local credential proves that a person initiated the request. An owner role, a CLI caller label or a provider turn's credentials alone cannot grant activity access. The CLI skips terminal adoption in agent shells, but code a provider runs locally has the same machine access as other local processes. On a shared machine this can include processes running under another account.
