---
name: protoui
description: Find the shape of a product surface by building comparable variants. Trigger on "protoui", "parallax", "find the product", "variants", "find UI", "refine UI", "UI feels wrong", "which layout", "prototype", clean-rooming a precedent, or when the user is circling what a product *is*. Not for backend or API shape; that is `muse` or `close`.
argument-hint: "What surface, what's unsettled, what precedent?"
stop: two dry rounds
figure: Lineup, where the witness picks and the officer never does
prevents: "wrong product: canonizing a surface nobody felt"
---
# protoui

**Stage a Lineup.** The officer does not pick: the suspects stand in the same light, against the same height marks, and the witness picks one, or none, or the jaw from three with the eyes from five. You may not tell the witness which suspect you favour before they choose, and you may not stage a lineup of one. The officer never sends a suspect home before the witness has seen them.

The UI comes first because it is the cheapest way to find what a user might want. It clarifies nouns, shows the real problem, and shows where the backend falls short. When the surface settles, `close` makes the backend real.

## Laws

- Make variants structurally different: layout, hierarchy, primary affordance. When drafts converge, redo one under a prohibition ("no card grid"). A difference in colour alone does not count.
- Overreach. Round 1 includes one variant past feasibility, and you prune none for that reason. The user cuts it, never you.
- Build on the real base: real components, real data, mounted in or beside the host page. Never rebuild proven production code inside a variant. Import it, and record each gap it exposes as Owed.
- Compare under the same conditions: side by side, or one param and a switcher.
- Variants are throwaway from day one, loudly named, with no polish.
- A variant that does not render is not in the lineup. A variant the user cannot open and click gets no verdict, so fix the render before you report the round.
- Report a round as one table the user can answer with `pros:` / `cons:` per named variant. The verdict comes back in that shape.
- A round that retired nothing and narrowed nothing produced no information. Reshape the next round.

## Knobs

A variant answers what the surface is. A knob answers which one, or how much, inside one variant. Use only variants while a round is divergent, because a knob across two structures forces them into one shape with branches, and that keeps the first shape before the alternatives were seen. Add knobs once one structure leads and its open questions are settings inside it. One round can carry both: the switcher picks the variant, and the knobs carry the leader's open questions.

- A knob puts one question on trial. Whatever has no knob is either the settled base or outside this round, and the report lists what was deliberately left unchanged, so the user can tell intent from coincidence and from neglect.
- A knob changes one value at one seam: a token, a prop, one module's option. A question that needs a forked module is a variant. This keeps the shared code shared, and it is why a knob's winner promotes cleanly.
- Each knob's first option is today's base, so a reset shows what main does now and the copied state shows only the proposal.
- Keep about five knobs, with two to four options each, labelled by what the user sees. Merge two knobs that interact, or say that they do, because an untried combination becomes the next coincidence.
- In a knob round the user's verdict is the copied knob state. It names the round and the commit, so it stays an anchor after the code moves, and its link opened on that commit rebuilds the view.
- A state knob puts the surface in a state the real system can reach (nothing connected, a refusal, an empty list) without driving it there. Its first option is the real data and every other option is a stand-in: the page shows which stand-ins are active, and the report lists them. Fake data is often what makes a prototype perceivable. A stand-in is how both sides see which parts of the round are fake.

## Loop

A round is: build variants, the user decides, record the verdict, reshape. Use `grill` on what the product is, interleaved with rounds and not as a gate, because a question a variant can answer is cheaper to build than to argue. Use `delegate` when the variants are many. The user sets how many.

User verdicts are the strongest signal. It is normal to lose the layout argument and win the product argument. Persist per `docs`: the open decisions and per-round verdicts stay in the live map, and settled rules are promoted. The winner is rewritten as production code, never promoted as it is, or it is recorded as a combination of variants. The round's losers are thrown away.

Mounting, the switcher bar and cleanup follow, scoped to this repo. A standalone page variant, for a question about one widget or interaction, is `page`.

## Mounting [scope: repo]

Prefer an existing host page. Variants render on the same route, gated by `?variant=`. Data fetching, params and auth stay, and only the rendered subtree swaps. A throwaway route (project routing conventions, named `prototype-*`) is a last resort, because an empty route hides problems a populated one exposes.

```tsx
const variant = searchParams.get('variant') ?? 'A';
return (
  <>
    {variant === 'A' && <VariantA {...data} />}
    {variant === 'B' && <VariantB {...data} />}
    {variant === 'C' && <VariantC {...data} />}
    <PrototypeSwitcher variants={['A','B','C']} current={variant} />
  </>
);
```

A shared `<Header>` is fine. A shared `<Layout>` defeats the comparison.

## Switcher bar [scope: repo]

The switcher is a fixed, bottom-centre, constant-width pill: a ← arrow, a `B — Sidebar layout` label, and a → arrow that wraps. The arrows update the URL param through the router, so the view is shareable and survives reload. Arrow keys cycle too, except when an input, textarea or contenteditable has focus. Make it look foreign to the page, so it reads as not part of the design. Gate it out of production builds. Build it once, as one shared component in the project's shared UI.

## Knobs floater [scope: repo]

Declare a round's knobs with `defineKnobs` from `@pe/web-kernel/knobs` (`ts/packages/web-kernel/src/knobs/knobs.ts`), in one module named after the round, and never in a panel of the round's own. The round's knobs then sit in the house floater (Ctrl+Alt+K) beside every dev knob. The floater copies the verdict line and replays it from `?knobs=`, and it marks a state knob as a stand-in. A settled knob becomes the default it chose, or stays as a tuning knob.

## Cleanup [scope: repo]

The winner is rewritten into production code to production standard. The losers, the switcher, the round's knobs module and throwaway routes leave main. Keep the full round on a throwaway branch only if the user's verdicts lacked confidence.
