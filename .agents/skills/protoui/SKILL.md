---
name: protoui
description: Discover the shape of a product surface by building comparable interactive variants. Trigger on "protoui", "parallax", "find the product", "variants", "find UI", "refine UI", "UI feels wrong", "which layout", "prototype", or when circling what a product surface should be. Not for backend or API shape; that is `muse` or `close`.
argument-hint: "What surface, what is unsettled, and any precedents?"
scope: general
---
# protoui

UI is the cheapest way to discover what a product actually is. Show genuinely different structural concepts under the same light so the user can react to real surfaces instead of arguing abstractly—and optimize for creative range, not rubric completion.

## How to run it

- **Make variants structurally different.** Vary layout, hierarchy, and primary affordance—not just color or spacing. Include at least one bold or boundary-pushing variant in round 1; let the user cut ideas rather than self-censoring early. If drafts converge, impose a creative constraint ("no card grid", "single keyboard-driven view") and try again.
- **Build on the right, real base.** Verify the base checkout/branch carries the live surface and spine under review (name the base SHA) before cutting variants. Import real components and real data from the host page; never rebuild proven production code inside a variant.
- **Polish to what is being judged.** Throwaway code still needs production-grade tactility, density, and motion whenever feel or interaction is on trial—sloppy styling or sparse mocks invalidate the verdict (or explicitly mark a round structure-only).
- **Verify every variant renders.** Fix broken renders or dead interactions before presenting a round—the user cannot judge a variant they cannot click.
- **Variants first, knobs second—and label intent clearly.** Use variants while structure is open (don't jam two architectures into one component behind flags). Introduce knobs once one structure leads and open questions are tuning choices inside it (each knob tests one question and defaults to today's base). In every round, state what is **on trial** vs. **deliberately unchanged or stand-in**, and anchor each review question inline to what the user should click or inspect.
- **Keep contrast in one head by default.** Have one strong taste model build 3–4 contrasting variants together in one context—it holds the full contrast space against each other and pays context-loading cost once. Never pre-specify variants and fan them out to separate models expecting diversity; only fan out across providers for *blind* divergence (giving two models the same open brief with no pre-assigned specs) when you want to break out of one model's aesthetic habits.
- **Iterate lightly and openly.** Present concise comparisons, let the user pick, mix elements across variants, or redirect, and use `grill` inline when a surface exposes a product question.
- **Graduate cleanly.** Rewrite the winning direction to production standard (never ship throwaway prototype code as-is), delete the losers, and use `close` to make the backend real.

## This repo

- **Mounting:** Prefer an existing host page gated by `?variant=`, keeping real data fetching, params, and auth while swapping only the rendered subtree (a shared `<Header>` is fine; a shared `<Layout>` defeats comparison). Use a throwaway `prototype-*` route only as a last resort.
- **Switcher bar:** Use a fixed, bottom-center pill (`←  B — Sidebar layout  →`) synced to `?variant=` with arrow-key cycling (disabled while typing in inputs). Style it deliberately foreign to the page and gate it out of production builds.
- **Knobs floater:** Declare round knobs with `defineKnobs` from `@pe/web-kernel/knobs` (`ts/packages/web-kernel/src/knobs/knobs.ts`) in a single round module so they appear in the house floater (`Ctrl+Alt+K`), support `?knobs=` replay, and flag stand-in states.
- **Cleanup:** Remove losers, the switcher, the round's knobs module, and throwaway routes before landing on `main`. Record settled rules in `docs` (`docs/design/SURFACE-PHILOSOPHY.md` or the feature ledger).
