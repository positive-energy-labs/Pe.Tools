---
name: docs
description: Where every kind of durable knowledge lives in Pe.Tools. Trigger on "capture", "record this", "ledger", "ADR", "owed", "save this durably", "write it up", "where should this go", before writing any markdown, or when another skill needs a persistence home. ADR and glossary formats live beside this skill.
scope: repo
---
# Docs

Code is the spec. Markdown holds only what code cannot say: *why*, *what was tried and failed*, and *what is still owed*. Prefer code, tests, or commit messages whenever they can carry the fact—except product and design verdicts, which always go in the feature ledger.

Rebuild docs to reflect current truth instead of appending layers forever, and sweep temporary docs once their effort ends (git keeps the history). There is no external issue tracker—open work is an `Owed` line in a ledger.

## Homes, by kind of knowledge

| Home | Knowledge |
|---|---|
| `docs/features/<name>/LEDGER.md` | Feature-scoped decisions, rejected paths, open work |
| `docs/features/<name>/MAP.md` *(deleted when effort ends)* | Live effort plan (variants, open slices, decision log) |
| `docs/adr/NNNN-slug.md` | Cross-feature architectural decisions or rejected architectures |
| Nearest package `AGENTS.md` Shared Language table; feature terms in `docs/features/<name>/GLOSSARY.md` | Domain vocabulary (`GLOSSARY-FORMAT.md`, `ADR-FORMAT.md` beside this skill) |
| Authority docs (registry below) | Hard-won, slow-changing rationale of wide breadth |
| `docs/DRIVE.md`; `ts/products/<name>/DRIVE.md` | How to drive the product (project-specific cases go in the private `pe-drive-witnesses` pod, never git) |
| `.artifacts/handoffs/<yyyy-mm-dd>-<topic>.md` | Disposable session-to-session bridges |
| Relevant `docs/features/<feat>/`, else `docs/research/` | Research findings |
| Code comments at the site; scoped grounding doc only when no code site exists | Behavior-proven platform facts (`FOOTGUN:`) |
| Nowhere | Everything else |

## Ledgers

A feature is a shipped product surface, web-route family, or capability. Sub-efforts, design sweeps, prototypes, and spikes write into the owning feature's ledger—never a new directory. Every `docs/features/<name>/LEDGER.md` has exactly three sections:

```markdown
# <feature> ledger

## Decided
- 2026-08-17, one-line decision, with the one-line why.

## Tried & rejected
- 2026-08-17, what was tried; why it failed.

## Owed
- open item. Delete the line when done; never mark "done".
```

Rules:
- Keep `Decided` and `Tried & rejected` as dated one-liners (needs >2 lines of rationale → probably an ADR).
- Delete `Owed` lines when done; git history keeps them.
- Rebuild rather than append when a ledger passes ~2 screens or predates current code—rewrite as current truth in one dated commit, cutting lines current code makes obvious or impossible.
- Cross-surface gaps belong in one owning ledger (e.g., design-system gaps in `docs/features/design-system/LEDGER.md` naming consumer routes); other ledgers cite it instead of duplicating.
- Track small tooling gaps at the site only when they meet the root comment policy. Upstream/SDK gaps with no repo code site go as one `Owed` line in the owning surface's ledger.
- Promote and delete in the same commit—never leave `HISTORICAL` or `CLOSED` banners on tracked docs. Use `git mv` (or append + delete) so git history follows. Before removing a file a guard names, grep for prose citations too.
- When sweeping a finished `MAP.md`, promote only expensive-to-rebuild or likely-to-be-reproposed items (`Tried & rejected` or rejected-architecture ADR); delete the rest with the map.

## Maps

Large efforts use `docs/features/<name>/MAP.md` with these headings in order:
`# <effort> map` → `## Nouns and invariants` → `## Ordered deletable slices` → `## Deletion criteria` → `## Risk tier per surface` → `## Decision log`.

Each slice row names its falsifier and observed paths (read by `crusade` drivers/carry rules). Delete the map once the effort closes.

## ADRs

`docs/adr/NNNN-slug.md` (next sequential number). Format: Context, Decision, Consequences, ≤1 page. Accepted ADRs are immutable; reversals are new ADRs that supersede them. Write an ADR only when a decision constrains multiple features (seam, proof lane, persistence model, public contract) or documents a rejected architecture so later agents don't re-propose it.

## Authority docs

Slow-changing, wide-breadth rationale that agents repeatedly fail to derive:
- `docs/design/SURFACE-PHILOSOPHY.md` — UI surface purpose and behavior
- `docs/features/agent/PHILOSOPHY.md` — agent design
- `docs/features/host/EFFECT-V4-PATTERNS.md` — Effect v4 host idioms
- `docs/features/spatial/READING-REVIT.md` — Revit geometry costs and illusions
- `docs/ARCHITECTURE.md`, `docs/BUILD.md`, `docs/OBSERVABILITY.md` — repo-wide authority

Add any new authority doc to this registry.

## `.artifacts/` & handoffs

`.artifacts/` is gitignored. Never touch build-tool directories at its root. Hand-managed homes:
- `handoffs/<yyyy-mm-dd>-<topic>.md` — prefer inline chat handoffs when small; delete file once durable points are promoted.
- `runs/<lane>-<yyyymmdd>[-<slug>]/` — dated evidence runs, `crusade` run directories, and `retro` outputs. Keep decisive verdicts in a ledger or committed research doc; git never archives `.artifacts/`.
- `tmp/` — disposable scratch anyone may delete anytime.
- Skill-owned workspaces (`debrief`, `recon`) live under `.artifacts/`.
- Worktrees go as sibling repo directories (`~/source/repos/Pe.Tools-<slug>`), never inside `.artifacts/`. Third-party research clones go in `./.explore/<repo>`.

## Grounding & greppable prose

- Follow the [root source comment policy](../../../AGENTS.md#source-comments) in all authored C# and JS/TS sources. Put behavior in code and schema descriptions in `[Description]` attributes. Preserve calibration and numerical reasoning in tests.
- A `// FOOTGUN:` names an observed external platform trigger and its consequence. On a second investigation or dispute, capture the behavior in a proof test at the owning surface.
- Use `// TODO:` and `// SHIM:` only for a concrete condition tied to a date or verified document or ADR. Together they are capped at 50 across the repo. Keep each marker on one line of at most 160 characters.
- Keep references standalone and link-only. Name code identifiers verbatim in docs (`FamilyModel`, `build_evidence`).

## Commits & deleted homes

- Lead commit messages with behavioral change; include rough size (`(+85/-2098)`) on large commits.
- `docs/context/` and `docs/rework/` are permanently retired—never recreate them.
