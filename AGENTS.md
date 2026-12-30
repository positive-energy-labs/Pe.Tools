# Pe.Tools

Pe.Tools improves how engineering designers at MEP firms work in Revit. **The product is Pea, a coding agent disguised as a Revit operator.** Pea does two things:
1. **Operates Revit**: host operations for the easy reads and edits, C# scripts on our libraries for real work (duct and pipe routing, sheets, Family Foundry migrations).
2. **Builds Pods**: turns a user's idea into a shareable, editable folder built on the same TypeScript and C# packages as our own products. The user brings intent; Pea handles the code.

Agents are users of everything here. Give APIs, tools, and errors UI-level care: discoverable, honest, inspectable. Libraries own meaning; the Revit add-in, host, CLI, and UI are thin adapters over them; C# operation definitions are the public contract and everything else is generated from them. One capability, one path to discover it; one stored truth, every view derived from it. Pea acts without asking and stages changes—safety nets (see, edit, undo, stop), not guardrails.

**Pea knows a capability only when a coworker's plain words reach it.** A new door lands with an ask in `eval/pea/asks/`, and the gate says so when one is missing. Pea may do everything: a wall that survives must justify itself and name the next door. Rulings and the reasons are in [ADR 0082](docs/adr/0082-pea-knows-a-capability-when-a-coworkers-words-reach-it.md).

## How we work

- **Think in capabilities.** Start with the user's gap, the larger intent and the proof. Consider real alternatives, the cost to callers and the mechanism underneath. Own this repo and its siblings. Leave the next change easier.
- **Drive to done.** Make reversible choices, verify them, clean up what you started and say what you chose. Delegate independent work (`delegate`). Save owner-only questions with recommendations for the end. Asked only to look, explain or review? Change nothing.
- **Own the right layer.** Pe.Tools owns product behavior and its proofs. PeSdk owns building, matching and operating Revit. The dispatcher owns machines and scheduling. Fix blockers where they originate.
- **Reality is the only oracle.** Prove the claim on the cheapest real surface that could falsify it. Use real storage, Host, Chromium or Revit where relevant, without mocks. Read writes back independently. Preserve unexplained failures and investigate before editing. Treat project models as hostile input.
- **Shrink the system.** Delete unnecessary state first. Encode what remains in types, schemas, generation or tooling. Reserve prose for judgment. Build greenfield unless asked for compatibility. Keep the user's machine recoverable.
- **Review whole capabilities sparingly.** Seek independent judgment while a redesign is cheap. Before landing, target public contracts, data loss, installed behavior and proofs that could falsely pass. Use a fresh non-author on another provider, never Codex unless asked. Report concrete harm on an ordinary path. No findings is a good result. One review, one round of fixes. If unresolved, redraw once or withdraw the change.
- **Write for a cold reader on a phone.** Lead with the verdict. Explain the few mechanisms that mattered, the tradeoffs and what remains unproven. Link evidence directly, use `show-me` where useful and keep status to one line.

## Hard rules

- **This repo is public.** Client names, models, and captures stay in gitignored `.private/`; committed files use aliases (`project-a`).
- **New worktree:** always run `mise trust && mise run setup` first.
- **Never `git stash`.** Every worktree shares one stash—commit WIP on your branch instead.
- **Never start or kill Revit yourself.** Only `pe-sdk` owns Revit sessions; raw `dotnet test` on Revit projects bypasses custody. A failed check is a reason to fix the check, not restart Revit.
- **Delete worktrees/scratch with `mise run clean <path>`** (avoids Windows approval stalls and junction loss).
- **Remote work runs a clean commit.** On exit 5, pass the emitted `NEEDS` line intact to your dispatcher.
- **Dev installs are disposable**—the checkout is what you are testing. Web UI targets current Chromium only (no polyfills or other browsers). Source comments are banned; the lint error lists the few exceptions.

## Start here

`mise tasks` lists commands. Use `execute` to choose a proof, `crusade` to coordinate autonomous work and `mise run verify:land` to verify a clean candidate. Code and command help outrank docs.

`docs/ARCHITECTURE.md` shows how the parts fit. Feature decisions and open work live in `docs/features/<name>/LEDGER.md`, cross-feature choices in `docs/adr/`. Read `docs` before writing Markdown and `house` before changing UI. Scratch goes in `.artifacts/`.
