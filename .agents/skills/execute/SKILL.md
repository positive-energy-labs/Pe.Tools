---
name: execute
description: "Choose how to prove a change and run it in Revit, a browser, Windows Sandbox or on another machine. Trigger on \"run\", \"test\", \"build\", \"prove it\", \"drive it\", \"spin up\", \"dev server\", or before a Revit session, browser check, installer check, long process, or proof claim."
scope: repo
---
# Execute

Everyday commands are in the root `AGENTS.md`. This is for choosing a proof and for the surfaces that cost minutes.

## Choose the proof

Write the claim as one sentence a user would care about, then pick the cheapest run that could show it false. Most wrong claims come from borrowing a neighbor's proof:

- **A build** says it compiles. It says nothing about what a running Revit or host has loaded.
- **A test in a fresh Revit** runs this checkout's add-in. It says nothing about the installed product.
- **A hot reload verdict** says the code arrived. Run the behavior again.
- **A host response or a scripted `element.click()`** skips the UI. Only real input in a real browser proves a page.
- **A checkout run** says nothing about the installer, and an installer that installs says nothing about Revit.

After a write, read the result back through a different path. Call a failure old only after you have seen it on the current base.

## Revit

`dotnet tool run pe-revit -- <verb> --help` is the manual (`session`, `test`, `seat`, `docs`), and `session start --plan` shows what a start will stage. What they will not tell you in time:

- **Write live checks on `@pe/drive` (`ts/tools/drive/`).** Run `node ts/tools/drive/drives/<name>.ts`; legacy `.py` drives are frozen. Check request fields and operation names on any machine before you spend a Revit start on them; most failed drives never reached the behavior.
- **A failed drive leaves Revit open.** Fix it and run the same command again: it reloads your code, reopens a clean model and repeats the check, usually in under two minutes. A pass closes Revit. If that pass reused an open Revit, run it once more before landing.
- **A dialog is never a dead end.** `pe-revit seat dialogs` lists the open dialogs of any Revit by pid, with their text, buttons, window handle and digest: one a session owns (`session list` has its pid) or one a person started. To answer one, take a lease with `seat acquire`, press the named button with `seat press`, and give the desk back with `seat release`; each verb's `--help` names its fields. On the unsigned add-in prompt for our own add-in the button is `Always Load`. A drive that stops at a dialog prints the first of them and starts clean on its next run, so press only in a Revit you mean to keep. A locked desktop refuses the press.
- **Repeating Revit tests while you fix? Run the same `test` command again.** It builds what changed, then reuses, reloads or restarts the Revit your last run left open, and says which. That Revit closes itself after a few idle minutes. Finish with one `--fresh` run. `--attach --launch <name>` on a Revit from a plain `session start` only compares: after an edit it refuses.
- **One `--match` pattern per run.** Choose one that covers everything you need.
- **Use 2026** unless the test needs 2025. `pe-revit` starts it with only our add-ins and Autodesk's, which is faster and keeps other add-ins from interfering. This is what `--quarantine` used to do; that flag is gone. Pass `--all-addins` only when another add-in is part of the check. Revit 2025 and older still load everything. A user who starts Revit, from Pe.Tools or Windows, gets all of their add-ins.
- **Revits run side by side.** Setups from different checkouts do not wait for each other, and teardown checks only what its own run started, so another Revit on the desk is never your failure. The screen, mouse and keyboard are shared: a check that types, clicks or uses `--foreground` claims `windows-desk:screen` as well as `windows-desk:revit` when you dispatch it.
- **Queue every drive you have at once.** The desk queue builds a drive's checkout before it takes a Revit (`tools/prepare_job.py`), and a build whose sources did not change is reused. A drive that does not parse or build fails there, with the build's own output. Queue several runs of `ts/tests/proofs/box-load.proof.ts` to see how many a machine runs at once and what each one loses by it.
- Drive disposable copies, never a user's open model. Do not open a `.rvt` by double-click or file association: it lands in whichever Revit is already running.
- Raw `dotnet test` on a Revit project bypasses all of this.

## Browser and host

- `pnpm --dir ts --filter @pe/pea pea browser guide` is the manual for driving a real browser headlessly. Preview tools are for showing the user a page.
- Extend a journey that exists: `ts/products/<product>/web/journeys/` or `ts/tests/e2e/`.
- `pnpm --dir ts dev` serves the checkout and prints its URLs. The host's receipt, with its port, is under the checkout's `.artifacts/pe-tools/state/service/`.
- Let the test configs choose worker counts, and let heavy commands queue. A "Waiting" message names the holder; run a long wait in the background instead of retrying. `python .agents/skills/execute/machine.py --help` lists what queues.
- Do not move `main` in the owner's checkout while their dev session runs there.

## Windows and installers

Revit, WPF, installers and signing need an interactive Windows desktop. Portable work belongs on Linux.

- Another machine runs your commit, not your edits. Send a script's path, not its text.
- `claude` and `codex` CLIs are unavailable on headless cloud boxes, so Pea live drives (`tools/drives/pea-fans.py`) must route to a Windows machine that has those CLIs installed.
- CI builds and test-installs every installer (the prove job of `.github/workflows/installer-candidate.yml` runs `mise run prove-installer lifecycle`); read that result first. Dispatch it with `artifact_run_id` to prove an earlier candidate without packing. Local time goes only to what CI cannot reach: Revit, Windows 11 trust prompts, a standard user, the live GitHub download of an update. `mise run prove-installer -- --help` lists the three proofs: `pack`, `lifecycle` in Windows Sandbox (a release needs one `--smart-app-control` pass), and `revit`, which starts Revit on the candidate without installing it.
- Put JSON and patterns in files, never inline in PowerShell. In Git Bash, set `MSYS_NO_PATHCONV=1` before passing an argument that starts with `/`. Never write source with PowerShell redirection.
- If only a person can do a step, give them every such step at once.

## Moving the SDK

Bump the version in `global.json`, `.config/dotnet-tools.json`, and `ts/pnpm-workspace.yaml` (`catalog["@positive-energy/revit-client"]`), then run `dotnet tool restore`, `pnpm --dir ts install`, `pnpm --dir ts codegen`, and `pnpm --dir ts/tests/repo-guards exec vp test run`.

To test an unpublished SDK build locally, add your local NuGet folder as a source in your user-level NuGet config (`~/.nuget/NuGet/NuGet.Config` or `%APPDATA%\NuGet\NuGet.Config`) outside the repo, and override `@positive-energy/revit-client` locally (for example via a user-level `.npmrc` scoped registry or a local `pnpm` override).
