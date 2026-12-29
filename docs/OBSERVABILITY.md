# Observability

The host makes one best-effort PostHog request per event in
`ts/apps/host/src/receipt-export.ts`. Offline, overloaded or shutting down, it can lose
events. There is no outbox or automatic retry. Old delivery rows remain untouched.
Local Work, action history, receipts and logs are independent of remote delivery.
The SDK can report installer failures separately, including when the host cannot start.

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
| `app_boot` | Revit add-in startup, host startup | Version fleet and daily active users. Host startup also reports listener and service claim timings, claim attempts and whether an update preceded startup. |
| `host_op` | each settled action receipt | op, origin_class, ts_only, outcome, `duration_ms`. Every catalog action, C# or TypeScript; a read is not an action. An action that did not succeed adds `status` and, when it failed, a closed `fault_code`: the refusal code it carries, else `action.failed`. Never the input, error text or issue messages (ADR 0018) |
| `refusal_count` | host request identity and the inner router (`app.ts`) | One per HTTP or in-process response that carries a refusal code in `x-pe-refusal`: `reason_code` (a key of `walls.ts`), `next` (its next door, absent when there is none), `origin_class` (`system` when the caller was refused before it was identified), `count: 1`, and `turn_id` when Pea was refused in a turn. Never the sentence. |
| `bridge_queue` | host Revit queue | `phase: queued` only when another op is ahead at enqueue; `phase: started` whenever the gate opens, with `wait_ms`. Both carry `op`, `request_id` (wire id), `session_id`, and `queue_depth` (at enqueue, including this op). Join phases by `request_id`; a blocked op retains its queued event. |
| `ribbon_click` | AdWindows `ItemExecuted`, filtered to `Pe.App.Commands` | `doc_title` leaves export (ADR 0018) |
| `palette_action` | none since the Do palette was deleted (2026-12-08); the host still accepts it so retained journals decode | Command posts recorded their queue outcome. Script clicks recorded the selected run mode. |
| `$exception` | Serilog Error/Fatal sink (Revit) | PostHog error tracking; ruled export is a code-only fingerprint, no message or raw stack |
| `ui_feedback` | Web feedback picker | Sends the comment, URL, selector, component names, HTML, bounds, viewport and cropped picture (up to 256 KiB) or picture error. The note stays editable in the open picker if delivery fails or is unconfirmed. |
| `agent_feedback` | Pea's `pe_feedback` tool | Sends the tooling problem, expected and observed behavior, workaround, references, caller kind and available thread and turn UUIDs. Returns a feedback ID only after acceptance. |
| `update_outcome` | Installed host | The host reports an offer once per version per boot. A settled request includes its outcome, versions, mode, failed step and exit code when known. |

The browser sends each caught fault to the host once. Settings keeps the eight most recent
problems in the tab. Error messages stay there. A host receipt confirms local recording only.
The host retains no copy of new feedback. If the connection ends before the response, a
manual resubmission can duplicate a report.

## Investigating a Revit exit

The host verifies the add-in against its connected Revit sessions before accepting a report.
Discovery can lag startup. The add-in retries the same pending receipt after 1, 2, 4, 8,
16 and 32 seconds. The next submission can restart delivery. The queue holds 64 facts in
memory and cannot survive a crash.

Look for an unfinished open followed by a nonzero Windows exit code in the same session.
Neither signal proves a crash or identifies an add-in. A bridge disconnect alone produces
no exit event. Observation requires the installed host and Tray to have seen the process
before it exited and to stay running through the exit.

## Support ZIP

Run [Export-PeDiagnostics.ps1](../tools/diagnostics/Export-PeDiagnostics.ps1) promptly.
The shared `pe-diagnostics` Pod writes to the firm's `Diagnostics` folder. Use
`-Destination` for local review. The standalone script defaults to the desktop.
The default window is seven days; installer, install-state and add-in records are kept
whatever their age. The ZIP holds:

- host, host supervisor, Revit add-in, Tray and PeaServer stall logs, and the installed version
- SDK update, session and registry records, from both updater layouts
- installer logs, and Windows installer, crash and code-integrity events that mention Pe or Revit
- summaries of up to three journals per Revit year (2023–2026)
- every Revit add-in manifest's name, size and time under the user's profile, plus the
  assembly path of Pe.Tools' own manifests and whether that file exists

The host log explains failures. `door.failed` gives the problem code, status and reason of each
request the host refused or could not finish. `space.answer` gives the outcome and duration of
each Space question and, for a gap, its kind and reason. `space.picture` times each scene read.

SDK session records include command responses, which can contain model data. Logs and
dialog records can name documents. The ZIP leaves out credentials, sign-in stores,
screenshots, browser profiles, databases, user activity logs, server traces, the contents
of other vendors' manifests and raw journals. Journal timings can include linked models.
Above 24 MiB only the first and last 12 MiB of a journal are scanned.

Masking is best effort. The exporter masks the tokens it can read on the machine, strings
shaped like tokens or passwords, and model file names in SDK records. Without a readable
host token it also masks bare IDs in product and service logs. Other private information
may remain, so review the ZIP before sharing it.

## Update diagnostics

Use `request_id` to match a settled update with its local receipt. Check the installed
version and the recovery result in Settings. A host that never restarts may have no
remote outcome. The host does not collect standby intervals or send installer timings.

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
results, raw messages and stacks. Revit process events use the verified session identifier.
The host omits free-form action, thread and turn identifiers and forwards existing UUIDs.

Explicit feedback and Pea's reports on its own tools carry written content (ADR 0019).
MCP usage events include tool name, duration, error flag, declared argument names, client
identity and, for `pe_do` and `pe_read`, `capability_key`: the built-in capability called, or only
its kind (`op:`, `pod:`, `revit:`) when the key is not one of ours. Other parameter values, results
and intent stay local.

The host masks Bearer tokens, `sk-` and `ghp_` prefixes and active registered credentials
in event text and captured console output. This is a limited text scrub. Other secrets,
encoded content and private details in images may remain. Review feedback before sending it.

## Deferred (re-entry triggers)

- Approval/edit/reject loop events — when pea stabilizes (best cost signal once real).
- Session replay, flight-recorder rings, a general-purpose forwarding queue, Sentry — ADR 0018 defers them
  (Sentry until fixed grouping still fails or an issue-to-PR workflow is requested).
- OTLP log streaming if file logs and events stop being enough.
- GitHub auto-issues from feedback events — when weekly skimming stops scaling.
- Opt-out surface — deliberate non-goal at internal-beta scale (the SDK CLI honors
  `PE_NO_TELEMETRY` for its own install events; the product clients do not read it).
