# Activity Pod

Three views of the activity this machine records. All read `shell.activity`, the same read Pea uses to draft time entries, through `pe.read("shell.activity", { fromMs, toMs })`. Copy a Page and change it to see your day your way.

- `page:@activity/pages/day`: Memtime-style vertical day view with Memory Aid (captured activities grouped into blocks with hovercards showing URL/detail and nested sub-activities, beside Calendar & Meetings highlighting attended calls), interactive colored Time Entries stored locally in the browser with one-click summary copy, and a Work Times / Project Totals sidebar.
- `page:@activity/pages/band`: pick a day and see every row as one band, one lane per observer (`attention`, `tray`, `capture`, `pea`, `revit`, `document`, `save`, `work`, `action`, `document-read`, `machine`, `sync`, `bluebeam`, then one lane per source that wrote observed rows). Hover a mark for its whole row. Unknown and conflicting attention is hatched, time after the read's horizon is shaded, and a blank stretch means no row says anything.
- `page:@activity/pages/time-entries`: pick a day and see its attention time grouped into candidate entries, each with start, end and time. Revit time goes to the document Revit put in front in that window, while the window title still names it. Other time goes to its window title's project. The two rules are at the top of the Page's script. Idle, locked, unknown and conflicting time is listed as unaccounted. "Copy as text" copies the list.

A foreground window is what was in front, not proof of work. Deciding what a stretch of time was belongs to the person, or to Pea in chat.

## Scripts

`pod.json` lists seven TypeScript files as entrypoints. Pea finds each as a script and can run it, and the Host runs each on its own schedule with the Node it ships, no build step. Six set `everyMinutes` and write dated rows into the activity read with `activity.observe`. `jobs/eod-wrapup.ts` sets `at` and wakes Pea instead. They import the same `@pe/*` packages our own code uses, and share the helpers in `jobs/host.ts`, which is not an entrypoint.

- `jobs/google-chat.ts`: one row per Google Chat message, with the conversation and sender and no text, read from an attached browser. First run copies two weeks.
- `jobs/google-meet.ts`: one row per stretch of a Google Meet call, saying whether you were presenting and had the microphone or camera muted. Stays running and looks every five seconds.
- `jobs/calendar.ts` and `jobs/fireflies.ts`: timed calendar events and recorded meetings, through the firm's gateway.
- `jobs/gmail.ts` and `jobs/drive.ts`: mail sent and received (no bodies) and Drive files you opened, through the firm's gateway. Both take `{fromMs, toMs}` to fill in any older span on demand.
- `jobs/eod-wrapup.ts`: at 17:00 on weekdays, or on wake if the machine slept past it, adds up the day without a model. Under 15 active minutes it stops there. Otherwise it wakes Pea to draft time entries.

To wake Pea from your own job, copy `runPea` from `jobs/host.ts`: `await runPea({ threadKey: "pod:my-pod:daily", title: "Daily check", prompt })`. It answers `{ threadId, reused }` once Pea has the prompt, not when Pea finishes. With a `threadKey`, later runs use the same chat: `threadMode: "fresh_session"` (the default) starts each run without the earlier ones in mind, `"continue"` keeps them, and a prompt sent while Pea is busy waits its turn. If the person archived or deleted that chat, a new one starts and `reused` is `false`. Without a `threadKey` every run opens a new chat. When Pea cannot start, for example because no provider is signed in, `runPea` throws with what to do next.

Copy one and change it to feed any other dated source into the same read: a row needs `id`, `at`, `through`, `kind`, `title` and whatever `data` helps. While writing one, `pea run jobs/calendar.ts` runs it from a terminal.
