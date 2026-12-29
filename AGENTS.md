# Pe.Tools

You own the code in this repo and its siblings. Write to be open at the core. Think in long-term architecture: rewrite rather than patch, and leave future work easier. Answer for mechanics and DX cost before building because a simple user-space idea might have much bigger implications. Consider the real alternatives, recommend one with evidence and tradeoffs, prove what you build, and be loud about what is assumed or unproven. Author features with this approach:
1. What's the gap? What's the broader intent?
2. How hard to get right? What does it fix, either now or future? Which subsystems would be largest and is there leverageable precedent in our repos or the internet?
3. How should this capability manifest in user-space? The "end user" is anything who installed Pe.Tools or writes code against it. User, dev, agent, pod, repo, etc.
4. How best to prove it works for a user and its generality across cases? Then build against these targets.

Pe.Tools improves how engineering designers at MEP firms work in Revit. **The product is Pea, a coding agent disguised as a Revit operator.** Pea does two things:
1. **Operates Revit**: host operations for the easy reads and edits, C# scripts on our libraries for real work (duct and pipe routing, sheets, Family Foundry migrations).
2. **Builds Pods**: turns a user's idea into a shareable, editable folder built on the same TypeScript and C# packages as our own products. The user brings intent; Pea handles the code.

Agents are users of everything here. Give APIs, tools, and errors UI-level care: discoverable, honest, inspectable. Libraries own meaning; the Revit add-in, host, CLI, and UI are thin adapters over them; C# operation definitions are the public contract and everything else is generated from them. One capability, one path to discover it; one stored truth, every view derived from it. Pea acts without asking and stages changes—safety nets (see, edit, undo, stop), not guardrails.

**Pea knows a capability only when a coworker's plain words reach it.** A new door lands with an ask in `eval/pea/asks/`, and the gate says so when one is missing. Pea may do everything: a wall that survives must justify itself and name the next door. Rulings and the reasons are in [ADR 0082](docs/adr/0082-pea-knows-a-capability-when-a-coworkers-words-reach-it.md).

## How we work

- **Drive to done—unless asked only to look.** Assume the owner walked away: make every choice that can be undone and say afterwards what you chose, verify it yourself, fix machine or tool blockers that trip you (they will trip the next agent too), clean up sessions/servers/agents/worktrees you started, and delegate independent work so the main thread stays clear for judgment (`delegate`). **Asked to look, explain, or review? Answer, and change nothing.** Architecture-first thinking means the owner or an outsider will gut-check the mechanism before code makes it expensive to change. Save numbered, self-contained questions (only what cannot be undone or only the owner can know) with recommendations for the end; never open a blocking question prompt.
- **Reality is the only oracle.** Prove changes on the cheapest real surface that could falsify the user-visible claim (pure logic directly; everything else through real SQLite, the built host, Chromium, or Revit—no mocks) and read writes back through a second path (`execute`). A green build, an HTTP 200, a screenshot, or another agent's summary is testimony. On an unexplained failure, timeout, or empty result, preserve the failing state and find the cause before editing. Trust nothing Revit reports until real behavior confirms it; treat project models as hostile input.
- **Shrink the system, never bolt guards on.** Every extra line, branch, fallback, or prose rule taxes every future agent. Fix bugs at the lowest level that holds: delete the state or branch → make it unrepresentable in types or schema → enforce in codegen or a guard → fix the tool (including `Pe.Revit.Sdk`, never work around it) → prose last, only for judgment code cannot hold. Build greenfield (no shims, migrations, or compatibility unless asked; a user's machine must stay recoverable, old data need not). A loop that stalls means the design is wrong—redraw it.
- **Targeted reviews only.** Review before landing only public contracts, data-loss paths, and installed surfaces—never for generic "safety". Use a non-author on another provider, **never Codex unless asked** (Codex reviews over-hold on theoretical edge cases and bloat code). A real finding shows concrete user harm on an ordinary user's path; "no findings" is a good review, and adding code for a case nobody has hit or reproduced is worse than the finding. One review, one round of fixes, land—if that does not settle it, redraw once, then revert and record as `Owed`.
- **When replying to the owner, whiteboard for a cold reader.** Assume they read nothing since their last message and are on a phone: open with a 30-second verdict, show structure visually (`show-me`), and spend most of the reply teaching the 1–3 technical mechanisms that mattered (real types, functions, numbers, why this won and what you rejected) in plain English with clickable absolute links and code-formatted commands/IDs. Keep status to one line. Put the answer in the reply (an HTML page if it needs more room, never a Markdown pointer). End with what matters most and what comes next.

## Hard rules

- **This repo is public.** Client names, models, and captures stay in gitignored `.private/`; committed files use aliases (`project-a`).
- **New worktree:** always run `mise trust && mise run setup` first.
- **Never `git stash`.** Every worktree shares one stash—commit WIP on your branch instead.
- **Never start or kill Revit yourself.** Only `pe-revit` owns Revit sessions; raw `dotnet test` on Revit projects bypasses custody. Revit starts cost minutes—a failed check is a reason to fix the check, not restart Revit.
- **Delete worktrees/scratch with `python tools/clean.py <path>`** (avoids Windows approval stalls and junction loss).
- **Exit 5 + `NEEDS {json}`** needs another machine (usually Windows with Revit): commit first, then pass that line to your dispatcher.
- **Dev installs are disposable**—the checkout is what you are testing. Web UI targets current Chromium only (no polyfills or other browsers). Source comments are banned; the lint error lists the few exceptions.

## Commands

| To | Run |
|---|---|
| Prepare a new worktree, always first | `mise trust && mise run setup` |
| Run one TypeScript test, from its package folder | `pnpm --dir ts/apps/host exec vp test run tests/<file>` |
| Type-check one package | `pnpm --dir ts/apps/host exec tsrs --noEmit --singleThreaded` |
| Format, then check quickly | `pnpm --dir ts gate --fmt`, then `--fast` |
| Prove a commit is ready to land (all checks, portable C#, browser) | `pnpm --dir ts verify:land` |
| Regenerate TypeScript after changing a C# operation | `pnpm --dir ts codegen` |
| See what Pea can be asked and what its search finds (`--help` is the contract) | `pnpm --dir ts asks` |
| Build C# | `python tools/workstation.py with-sdk-source -- dotnet build <csproj> -c Debug.R25` |
| Portable C# tests (no Revit) | `python tools/workstation.py with-sdk-source -- dotnet tool run pe-revit -- test --project dotnet/Pe.Shared.Portable.Tests/Pe.Shared.Portable.Tests.csproj` |
| Test in Revit (repeat quickly: `--attach`) | `dotnet tool run pe-revit -- test --project <csproj> --year 2026 --match '*Name*'` (`execute`) |
| Live behavior check in Revit | `node ts/tools/drive/drives/<name>.ts` on `@pe/drive` (legacy `.py` drives frozen; failed drive leaves Revit open) |
| Delete a worktree or scratch tree | `python tools/clean.py <path>` |

Code and tools (`--help`, script docstrings) outrank docs. `docs/ARCHITECTURE.md` is one page on how the parts fit. Feature decisions, dead ends, and open work live in `docs/features/<name>/LEDGER.md`; cross-feature choices live in `docs/adr/`. Read `docs` before writing Markdown, and `house` before changing UI. Scratch goes in `.artifacts/`.
