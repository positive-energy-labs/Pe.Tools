# Observability

The host sends product events through one PostHog client in
`ts/apps/host/src/receipt-export.ts`. The browser and Revit add-in submit typed facts to
the host. The SDK can report installer failures separately, including when the host cannot start.

`ts/packages/runtime/src/analytics.ts` selects the key source by runtime. Installed builds use
`telemetry.posthog` from the installed `product.payloads.json`. A development checkout uses only
the firm's explicit `posthog.api-key` in `keys.json`. Missing configuration disables remote export.

## Events

| Event | Source | Notes |
|---|---|---|
| `revit_document_open` | Revit add-in | Match `started` and `finished` by `request_id`. Both include the number of non-linked documents already open. Completion adds `outcome` and `duration_ms`. No document names, paths or model IDs. |
| `revit_closing` | Revit add-in | Best-effort notification that application shutdown began. It can be lost on exit. |
| `revit_process_exit` | Installed host through Tray | Windows reported a signed `exit_code` for a verified Revit process. Join `revit_process_session_id` to the add-in's `process_session_id` on the same installation. |
| `revit_watch_failed` | Installed host through Tray | The observer could not verify the process or read its exit code. Exclude these from exit counts. |
| `app_boot` | Revit add-in startup, host startup | version fleet + DAU denominator. The installed host adds `foreign_addin_count` and `foreign_addin_years`: Pe.Tools `.addin` manifests Revit can load that are not this install's own, found by the manifest `legacy[]` rule the SDK MSI uses (`foreign-addins.ts`); counts and year tokens only, no paths |
| `host_op` | host `POST /call` dispatch, and each settled action receipt | op, origin_class, ts_only, outcome, `duration_ms`. A settled action adds `status` and, when it failed, a closed `fault_code`: the refusal code it carries, else `action.failed`. Never the input, error text or issue messages (ADR 0018) |
| `refusal_count` | host request admission (`request-identity.ts`) | `reason_code`, `count: 1` per refused request. Admission counts its own refusals and every door 403 that names its code in `x-pe-refusal`; the code is the closed `receiptReasonCodeSchema`, else `refused` |
| `bridge_queue` | host Revit queue | `phase: queued` only when another op is ahead at enqueue; `phase: started` whenever the gate opens, with `wait_ms`. Both carry `op`, `request_id` (wire id), `session_id`, and `queue_depth` (at enqueue, including this op). Join phases by `request_id`; a blocked op retains its queued event. |
| `ribbon_click` | AdWindows `ItemExecuted`, filtered to `Pe.App.Commands` | `doc_title` leaves export (ADR 0018) |
| `palette_action` | none since the Do palette was deleted (2026-12-08); the host still accepts it so retained journals decode | Command posts recorded their queue outcome. Script clicks recorded the selected run mode. |
| `$exception` | Serilog Error/Fatal sink (Revit) | PostHog error tracking; ruled export is a code-only fingerprint, no message or raw stack |
| `ui_feedback` | web feedback picker → host `POST /pe/feedback` | user note on one picked element: comment, url, selector, component + stack names, html, rect, cropped WebP `picture` data URL (≤256KB, else `picture_error`). Awaited: the popover keeps the note until PostHog accepts |
| `agent_feedback` | Pea's `pe_feedback` tool, host `POST /pe/agent-feedback` | Pea's report on its own tooling: surface, expected, observed, workaround, refs, with host-stamped caller, opaque thread/turn ids, harness and model. Kept locally first in `pe.db` (`kv` namespace `agent-feedback`); exported through the serialized durable delivery loop (`drainDurable`) scoped to the recording `install_id` (rows from another install are skipped), retried every 60 s on failure and on host startup with the original `feedbackId` as the event `uuid`, and marked delivered (`kv` namespace `agent-feedback.delivered`) once accepted (ADR 0019) |
| `update_outcome` | Installed host | An offer carries `phase=available`. For timing, filter to `finished` and `failed` and group by `request_id`. |

## Investigating a Revit exit

The host verifies the add-in against its connected Revit sessions before accepting a report.
Discovery can lag startup. The add-in retries the same pending receipt after 1, 2, 4, 8,
16 and 32 seconds. The next submission can restart delivery. The queue holds 64 facts in
memory and cannot survive a crash.

Look for an unfinished open followed by a nonzero Windows exit code in the same session.
Neither signal proves a crash or identifies an add-in. A bridge disconnect alone produces
no exit event. Observation requires the installed host and Tray to have seen the process
before it exited and to stay running through the exit.

Run the shared `pe-diagnostics` export promptly. Even limited exports include summaries
of up to three recent journals per Revit year (2023–2026). Timings can include linked
models. For files above 24 MiB only the first and last 12 MiB are scanned. Full text is
opt-in with `-IncludeRevitJournals` and no `-Destination`. Review the local archive under
`%LOCALAPPDATA%\Pe.Diagnostics-Review` before sharing. Redaction can miss private data.
Journal text stays out of PostHog.

## Update diagnostics

The target is at most 120,000 ms from admission to settlement. Filter PostHog for
`update_outcome` with `update_diagnostic` set. The value is `failed`, `refused`, `warning`,
or `slow` for an otherwise successful overrun. Check `update_over_budget` independently.
When the total is missing, a measured phase or the first recorded step through completion
can prove an overrun. Unknown totals stay unknown.

For installed Windows updates with a known duration of up to 24 hours, the host checks
the System log for sleep and Modern Standby transitions after settlement. Only aggregate
milliseconds reach PostHog. Compare `duration_ms` with `standby_ms` and
`outside_standby_ms`. The latter includes time spent waiting while awake. Missing log
coverage, unmatched transitions and read failures leave both extra durations unset.
Zero standby means no recorded standby interval. The two-minute threshold always uses
elapsed time when available.

Inspect version, mode, failed step, exit code, download, handoff, installer, validation,
component processing, files copied and removed, and recovery together. Intervals overlap.
Do not add them. A failed readiness check records time spent checking, which can exceed
the time the application was unavailable. A Revit process starting during the update
does not establish who started it.

When a configured installed host records a diagnostic, it commits the local receipt and
an `update.pending` key together in `pe.db`. Delivery runs in the background. Failed sends
retry after a minute and on startup with the same request UUID. Success clears the key.
Ordinary fast successes remain best effort. An unsettled update or a host that never starts
cannot send this summary. Resetting the database also discards pending reports.

For a specific update, run `tools/diagnostics/pe-update-diagnostics/tools/Export-Update.ps1`
with `-Request` and the request UUID or its first eight characters. The shared Pod writes a
JSON file under `Pe.Tools/Diagnostics`. Use `-Destination` for local inspection. The file
includes PC and Windows account, installed version at collection, update steps, timings,
MSI markers and validation gaps, and matching Windows Installer event codes. For completed
updates lasting up to a day the script also checks for sleep, resume and Modern Standby
transitions during the update. It records only their event IDs and UTC timestamps.
An empty query does not prove the computer stayed awake. Raw logs, wake sources, document
paths and event messages stay local.

## What Pe.Tools collects

Installed Pe.Tools events name the Windows account and PC. PostHog displays a profile named
`<windows_user> on <machine_name>` for each installation. Usage events include the version,
actions, durations, counts and fixed failure codes. The host disables IP-based location.
A development checkout sends no account or PC name. There is no opt-out.

## Export boundary (ADR 0018, ADR 0073)

The host keeps `install_id` as the distinct ID. It applies the per-event field allowlist in
`eventFields` before adding its own `machine_name`, `windows_user` and profile properties.
If the OS cannot supply valid names, the host skips the profile update. Callers cannot set
these fields. Automatic usage and update reports exclude document titles, paths, inputs,
results, raw messages, stacks and credentials.

Explicit feedback and Pea's reports on its own tools carry written content (ADR 0019).
MCP usage events include tool name, duration, error flag, declared argument names and client
identity. Parameter values, results and intent stay local.

Payloads are size-bounded at 256KB/side with `*_truncated: true` + byte size — truncation is
itself a tuning signal, not silent loss.

## Deferred (re-entry triggers)

- Approval/edit/reject loop events — when pea stabilizes (best cost signal once real).
- Session replay, flight-recorder rings, a general-purpose forwarding queue, Sentry — ADR 0018 defers them
  (Sentry until fixed grouping still fails or an issue-to-PR workflow is requested).
- OTLP log streaming if file logs and events stop being enough.
- GitHub auto-issues from feedback events — when weekly skimming stops scaling.
- Opt-out surface — deliberate non-goal at internal-beta scale (the SDK CLI honors
  `PE_NO_TELEMETRY` for its own install events; the product clients do not read it).
