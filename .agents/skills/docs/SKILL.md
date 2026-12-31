---
name: docs
description: Decide whether something deserves writing down, where it lives, and how to write it. Trigger on "capture", "record this", "ledger", "ADR", "owed", "save this durably", "write it up", "where should this go", before writing any markdown, or when another skill needs a persistence home. ADR and glossary formats live beside this skill.
scope: repo
---
# Docs

Code says what. Markdown says only what code cannot: why, what was tried and failed, and what is still owed. A sentence costs every agent that reads it, and it goes stale without telling anyone. The best home for a fact is where it is needed: a type, a guard, an error message, `--help`. Try those first.

## Homes

| What you have | Where it goes |
|---|---|
| A decision, a dead end or open work on one feature | `docs/features/<name>/LEDGER.md` |
| A choice that binds several features, or a rejected architecture | `docs/adr/NNNN-slug.md` (`ADR-FORMAT.md`) |
| How the parts fit | `docs/ARCHITECTURE.md`, one page |
| A rule nearly every task needs | root `AGENTS.md`, the only file every agent sees |
| A rule for one kind of work | the skill for that work |
| How to use a tool | the tool's `--help`, docstring or error |
| A platform trap | `// FOOTGUN:` at the line it bites |
| A plan for a large effort | `docs/features/<name>/MAP.md`. Open with `## Done when`, one `- id: observable outcome` per line. Name real callers, effects and what disappears. Delete on completion. |
| Research | the feature's folder, or `docs/research/` |
| A session handoff, evidence, scratch | `.artifacts/` (`handoffs/`, `runs/`, `tmp/`), never committed |
| Client facts | `.private/`, never committed |

Work under a feature that exists; a sub-effort or prototype is not a new feature.

## Ledgers

Three sections: **Decided**, **Tried & rejected**, **Owed**. Each entry is a dated line with its reason. A decision that needs a paragraph is probably an ADR. Delete an owed line when it is done. Rewrite the ledger as current truth when it outgrows two screens; git keeps the old one.

## ADRs

One page: context, decision, consequences. A reversal is a new ADR that supersedes the old one. Where an ADR carries an amendment, the amendment wins.

## Writing it

- Give the reason, and the rule often follows without being stated. A rule without its reason gets applied where it does not belong.
- Never copy a tool's flags, a version, a count or a file list. The copy will be wrong within weeks and agents will trust it.
- Say it once and link to it. Two copies become a contradiction.
- Delete as you promote. No "historical" banners. Search for a file's name before you move or delete it.
