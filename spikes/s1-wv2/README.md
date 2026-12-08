# Spike J-G0-S1 · s1-wv2 (throwaway)

Measures a hidden, pre-warmed WebView2 overlay in Revit 2026 (raw Win32 owned popup + `CoreWebView2Controller`, no
WPF host, Revit's shipped WebView2). On the first Idling it pre-warms; once a view is active it drives itself with
injected keystrokes (SendInput) and writes `%TEMP%\pe-s1-wv2.json` plus a progress log `%TEMP%\pe-s1-wv2.log`.

| Phase | Proposition | Instrument |
|---|---|---|
| A ×20 | warm show → first injected key reaches the page < 30 ms | Stopwatch from `Overlay.Show()` to the page's `keydown` message arriving in C# (upper bound) |
| B ×10 | Esc hides and focus lands on `AfxFrameOrView*`; injected `VV` then opens Visibility/Graphics | `GetFocus` class + foreground dialog title |
| C ×10 | Enter on `vg` → `RevitTaskQueue` admission / `PostCommand` < 5 ms; post-action focus back on the view after the dialog closes | One Stopwatch (QPC): stamp just before the Enter `SendInput` → host receipt → admission (`enterToAdmitMs`; `recvToAdmitMs` reported apart); dialog-open time reported apart |

Show path (S1b): the popup and controller stay visible for life, parked off-screen at final size; Show is one
activating `SetWindowPos` move-in + `MoveFocus`, Hide parks it again. No `ShowWindow`/`IsVisible` toggles.

Shutdown: `AppCore.Shutdown` disposes the controller and window and logs `shutdown disposed cleanly in N ms`.

## Phase 2 run (Revit desk, Windows, from this checkout's root)

Preconditions: desk unlocked and display awake (`Get-Process LockApp,LogonUI`); no other session holds Revit 2026
custody; **nobody touches keyboard or mouse from `open` until the log says `run done`** (≈1–2 min).

```powershell
dotnet build spikes/s1-wv2/S1Wv2.csproj -c Debug.R26
New-Item -ItemType Directory -Force .artifacts/runs/one-surface-20261208/spikes | Out-Null
Copy-Item "C:\ProgramData\Autodesk\RVT 2026\Dynamo\Samples\Data\DynamoSampleModel.rvt" .artifacts/runs/one-surface-20261208/spikes/s1-model.rvt
Remove-Item $env:TEMP\pe-s1-wv2.json, $env:TEMP\pe-s1-wv2.log -ErrorAction SilentlyContinue
dotnet tool run pe-revit -- session start --project spikes/s1-wv2/S1Wv2.csproj --year 2026
$id = '<session id printed above, e.g. s1wv2-26-...>'
dotnet tool run pe-revit -- open (Resolve-Path .artifacts/runs/one-surface-20261208/spikes/s1-model.rvt) --id $id
# the session gives Revit its own %TEMP% (a GUID subfolder of yours); take the newest log there
$log = (Get-ChildItem $env:TEMP -Filter pe-s1-wv2.log -Recurse -Depth 2 | Sort-Object LastWriteTime | Select-Object -Last 1).FullName
# wait until the log ends with "run done" (poll; do not sleep inside one long call)
Get-Content $log -Tail 5
dotnet tool run pe-revit -- stop --id $id --unsaved discard
Get-Content $log -Tail 3   # expect "shutdown disposed cleanly in N ms"
Copy-Item $log, ([IO.Path]::ChangeExtension($log, '.json')) .artifacts/runs/one-surface-20261208/spikes/
```

Read `verdict` in the JSON first, then each phase's `p50/p95/max` and per-rep records. Re-run inside the session with
the **S1 Run** ribbon button (Add-Ins tab). If `error` says Revit never became foreground, click the Revit title bar
once and press S1 Run.

Known ceilings: English Revit UI assumed (dialog title match); waits poll at ~15.6 ms timer granularity (measured stamps
are event-driven, not polled); Phase A's number includes the page→host message hop.
