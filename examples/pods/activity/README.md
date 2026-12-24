# Activity Pod

Two plain views of the activity this machine records. Both read `shell.activity`, the same read Pea uses to draft time entries, through `pe.read("shell.activity", { fromMs, toMs })`. Neither stores or changes anything. Copy a Page and change it to see your day your way.

- `page:@activity/pages/band`: pick a day and see every row as one band, one lane per observer (`attention`, `tray`, `revit`, `document`, `save`, `work`, `action`, `document-read`, `machine`, `sync`, `bluebeam`, `browser`, then one lane per source that wrote observed rows). Hover a mark for its whole row. Unknown and conflicting attention is hatched, time after the read's horizon is shaded, and a blank stretch means no row says anything.
- `page:@activity/pages/time-entries`: pick a day and see its attention time grouped into candidate entries, each with start, end and time. Revit time goes to the document Revit put in front in that window, while the window title still names it. Other time goes to its window title's project. The two rules are at the top of the Page's script. Idle, locked, unknown and conflicting time is listed as unaccounted. "Copy as text" copies the list.

A foreground window is what was in front, not proof of work. Deciding what a stretch of time was belongs to the person, or to Pea in chat.

## Jobs

`pod.json` lists four TypeScript files under `jobs`. The Host runs each on its interval with the Node it ships, no build step, and each writes dated rows into the activity read with `activity.observe`. They import the same `@pe/*` packages our own code uses.

- `jobs/google-chat.ts`: one row per Google Chat message, with the conversation and sender and no text, read from an attached browser. First run copies two weeks.
- `jobs/google-meet.ts`: one row per stretch of a Google Meet call, saying whether you were presenting and had the microphone or camera muted. Stays running and looks every five seconds.
- `jobs/calendar.ts` and `jobs/fireflies.ts`: timed calendar events and recorded meetings, through the firm's gateway.

Run one by hand with `pea run jobs/calendar.ts`. Copy one and change it to feed any other dated source into the same read: a row needs `id`, `at`, `through`, `kind`, `title` and whatever `data` helps.
