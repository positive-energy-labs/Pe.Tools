---
name: what-happened-when
description: Say what happened on this computer and when, from its own record of the day. Use for "what did I work on yesterday", "what was I doing when Revit crashed", "when did I last sync", "who synced", "what did you change", "open what I had Friday afternoon", last week, a timesheet or time entries, a blank stretch in the day, or "are you recording me".
finds: what did I work on, what did I get done, timesheet, time entries, hours, put my hours in, yesterday, today, tuesday, last week, by project, time tracking, billable, my day, when did I last sync, who synced, what was I doing, when revit crashed, what did you change, open what I had, where did the time go
---

# What happened, and when

This computer keeps a private record: the window in front every few seconds, models opened, saved and synced, Pea's turns and commands, Revit exits, calls, Bluebeam Studio actions, and whatever mail, chat and meetings its scripts copy in. Read it before asking the person what they were doing, which model it was, or what changed.

Read with host("reads.value",{body}) from @pe/sdk in a TypeScript run with body {read, args}:

- shell.activity, args {fromMs, toMs, sources?, newestFirst?}: everything on the computer. Work out the person's local day or hour, then pass UTC milliseconds. Repeat with after = next until null. Pass sources to skip the window rows when you need only a few kinds.
- shell.timeline, args {document}: one model's own history, over any length of time, with who synced.

Times in the answer are UTC milliseconds. Say them in the person's local time, and name models by title, never by id.

## Reconstruct a moment

Read 15 minutes either side with every source, then widen if it is thin. Put the rows in order: the window in front (attention rows), the model and view in Revit (revit), saves and syncs, calls, and what Pea was running. Say what was on screen and what was saved. A window in front does not prove work in it.

## What did I work on

1. Read the whole local day, or each day of the week in turn, every page.
2. Attention rows are the time; the other rows overlap them, so never add those up. Leave out idle, locked, unknown and conflict.
3. Group by project from window titles, document keys, saves, syncs and Pea's chats. Mail, chat and meetings from the same hours explain what a stretch was for.
4. Lead with the projects and what was done on each. Then say how much time is unaccounted for and why.

For time entries, answer in chat with one row per entry: start, end, duration, project, short description, and what it rests on. Mark a guess as a guess. Never fill a gap with hours, and never round a gap into a project; ask the person what the gap was.

## Revit died

1. Read the last hours with sources ["machine", "document", "save", "sync", "action", "revit"], newestFirst true. A revit_process_exit row is the exit. One with no revit_closing shortly before it, or with a nonzero exitCode, did not close normally. If there is no exit row, the tray was not watching: use the last revit and document rows and say the time is approximate.
2. Find the last save and the last succeeded sync of each model that was open. Work up to the save is in the file on this computer. Work up to the sync reached central. Anything after the last save may be lost.
3. Say those two times and what was on screen between them and the exit. You cannot know which edits were lost, so do not list any. Reopen the model and compare with what the person remembers. If Revit offers a recovery file, tell them before they dismiss it.
4. A local with a save newer than its last sync still holds work central does not have. Open that local, not a new one.

## When did I last sync, and who synced

shell.timeline for the model: the last document-sync row. Its label says whether it succeeded, what was captured, and who synchronized. For every model at once, use shell.activity with sources ["sync"], newestFirst true. Only syncs made from this computer are recorded; a coworker's sync from theirs is not, so say that rather than "nobody else synced".

For what changed between two syncs, pass their ids as before and after to op:document.sync.compare. It works with Revit closed. A gap answer names the sync that kept no inventory: pick the nearest sync that did, and give its date.

## What did you change

1. For one model, shell.timeline: the run rows name the command. For everything, shell.activity with sources ["action"]: key is the command, label the script or Revit command it ran, document the model. Rows with run set are Pea's; the rest are the person's or a Page's. An action has a row for each state, so the last row with its id is how it ended.
2. Read op:action.read with the id for the ones that matter: what went in, what it wrote, why it failed.
3. Answer with what changed in the model, not a list of commands. A command that ended unknown or incomplete may have changed something: read the model back before calling it done or undone. A Pod's TypeScript script leaves no action row, so say so if one ran.

## Open what I had Friday afternoon

Read that afternoon with sources ["document", "revit", "save"]. Find each model by its title among the recent rows of find(); a file on this computer also opens by its path. Ask op:instances.plan-open what opening it would do, then run op:instances.open with the same input and that plan's id. If the record holds several models and the request means one, take the one in front longest and name the others.

## When the record has holes

Check coverage before saying nothing happened.

| What you see | What it means | What to do |
|---|---|---|
| A long unknown stretch in attention rows | Recording was paused, the Pe.Tools tray was not running, or the computer was off | Rebuild what you can from saves, syncs, actions, mail and calendar, which are kept anyway. The windows are gone for good |
| Reading up to now, trayCutoffMs equals asOfMs | Nothing is recording windows right now | Ask the person to point at the Pe.Tools icon by the clock. "Activity paused": right-click it and choose "Resume local activity recording". No icon: start Pe.Tools again |
| activity evicted, or hostFacts gap | The record is full and its oldest rows were dropped, or some cannot be read | Say how far back it goes. Do not call earlier days empty |
| An observed source with an old syncedMs, or missing | That script stopped or was never set up, so its mail, chat or meetings are missing | Find it with find() and run it. Mail and Drive accept {fromMs, toMs} for an older day |
| pea or bluebeam unreadable | That source could not be read this time | Say so and carry on with the rest |

If a read answers activity.changed, send it again without after. If it answers activity.size, read the time on either side of the row it names.

## Are you recording me

Answer plainly:

- Yes, unless it is paused. It keeps the title of the window in front, the web address without its query, the page or sheet in Bluebeam, Word and Excel, idle and locked time, and which app used the microphone or camera. It keeps no keystrokes, screenshots, sound or video. Addresses in private browser windows are kept too.
- It stays on this computer, in Pe.Tools' own database. Old rows drop off as new ones arrive.
- To pause it, right-click the Pe.Tools icon by the clock and choose "Stop local activity recording". What was already kept stays. Opens, saves, syncs and Pea's commands are still recorded while it is paused.
- When Pea reads the record to answer a question, the AI provider sees the titles and addresses it reads.
