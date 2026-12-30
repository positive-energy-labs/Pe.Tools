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

`dotnet tool run pe-revit -- <verb> --help` is the manual, exit codes included (`session`, `test`, `ops`, `docs`, `seat`). What it will not tell you in time:

- **Start with `pe-revit session match`, and run it again after each edit.** It builds, then reuses, reloads, restarts or starts a Revit, whichever is cheapest for your code. The project is `dotnet/Pe.App/Pe.App.csproj`. Pass `pe-revit session match --background` unless you need the window; the two are not swapped for each other. It never takes a Revit a person started.
- **Explore with ordinary calls** (`ops invoke`, `docs`, `test`) on the session it names. Your hold ends two minutes after your last command, so for longer work pass `pe-revit session match --holder-pid <pid>` for a process that lives as long as you need it. For a disposable copy without a proof, run `pe-revit ops invoke --op docs.clone --input-json '{"sourcePath":"...","openCloned":true}'` (not yet run from a shell); matching again closes that copy without saving. There is no command to start a Host on that Revit outside a proof; use a proof (`withRevit`, which calls `startHostInstance({ revit: { launchId } })`). When done, close any non-disposable document and leave the Revit open: it closes itself.
- **Repeating tests while you fix?** `pe-revit test` finds its Revit the way match does. `pe-revit test --attach` only uses one that is already open and refuses when a reload cannot load your code. Before landing, run once with `pe-revit test --fresh`: a warm Revit can hide what startup breaks.
- **Keep an answer worth having as a proof**, `ts/tests/proofs/<name>.proof.ts`: an ordinary test around `withRevit` (`year`, `model`, optional `fresh`, `screen`, `host`). It builds before it takes a Revit, works on a copy of the model, and prints its outcome and evidence folder. `deferred` (exit 75) means every Revit was busy: run it again later. `node ts/tests/proofs/src/models.ts` lists this machine's models. Type-check the package before you spend a Revit on it. For a fresh Revit on a landing run, `fresh: true` in the proof is the only way.
- **A dialog is never a dead end.** `pe-revit seat dialogs` lists the open dialogs of any Revit by pid, with their text, buttons, window handle and digest; `seat revits` finds the pid. To answer one, take a lease with `seat acquire`, press the named button with `seat press`, and give the desk back with `seat release`. On the unsigned add-in prompt for our own add-in the button is `Always Load`. A locked desktop refuses the press.
- **Use 2026** unless the year is the question. Revit 2024 cannot reload, so every edit there costs a restart.
- **Revits run side by side**, so another one on the desk is never your failure. The screen, mouse and keyboard are shared: a proof's `NEEDS` line does not say `screen`, so the dispatcher must say it when a check types, clicks or needs a visible window.
- Work on disposable copies, never a user's open model. Do not open a `.rvt` by double-click or file association: it lands in whichever Revit is already running.

## Browser and host

- `pnpm --dir ts --filter @pe/pea pea browser guide` is the manual for driving a real browser headlessly. Preview tools are for showing the user a page.
- Extend a journey that exists: `ts/products/<product>/web/journeys/` or `ts/tests/e2e/`. A new check of a page and its Host without Revit goes in `ts/tests/proofs/tests/`.
- `pnpm --dir ts dev` serves the checkout and prints its URLs. The host's receipt, with its port, is under the checkout's `.artifacts/pe-tools/state/service/`.
- Let the test configs choose worker counts, and let heavy commands queue. A "Waiting" message names the holder; run a long wait in the background instead of retrying. `python .agents/skills/execute/machine.py --help` lists what queues.
- Do not move `main` in the owner's checkout while their dev session runs there.

## Windows and installers

Revit, WPF, installers and signing need an interactive Windows desktop. Portable work belongs on Linux.

- Another machine runs your commit, not your edits. Send a script's path, not its text.
- A proof that talks to Pea needs a machine with the `claude` or `codex` CLI. Headless cloud machines have neither.
- CI builds and test-installs every installer (the prove job of `.github/workflows/installer-candidate.yml` runs `mise run prove-installer lifecycle`); read that result first. Dispatch it with `artifact_run_id` to prove an earlier candidate without packing. Local time goes only to what CI cannot reach: Revit, Windows 11 trust prompts, a standard user, the live GitHub download of an update. `mise run prove-installer -- --help` lists the three proofs: `pack`, `lifecycle` in Windows Sandbox (a release needs one `--smart-app-control` pass), and `revit`, which starts Revit on the candidate without installing it.
- Put JSON and patterns in files, never inline in PowerShell. In Git Bash, set `MSYS_NO_PATHCONV=1` before passing an argument that starts with `/`. Never write source with PowerShell redirection.
- If only a person can do a step, give them every such step at once.

## Moving the SDK

Bump the version in `global.json`, `.config/dotnet-tools.json`, and `ts/pnpm-workspace.yaml` (`catalog["@positive-energy/revit-client"]`), then run `dotnet tool restore`, `pnpm --dir ts install`, `pnpm --dir ts codegen`, and `pnpm --dir ts/tests/repo-guards exec vp test run`.

To test an unpublished SDK build locally, add your local NuGet folder as a source in your user-level NuGet config (`~/.nuget/NuGet/NuGet.Config` or `%APPDATA%\NuGet\NuGet.Config`) outside the repo, and override `@positive-energy/revit-client` locally (for example via a user-level `.npmrc` scoped registry or a local `pnpm` override).
