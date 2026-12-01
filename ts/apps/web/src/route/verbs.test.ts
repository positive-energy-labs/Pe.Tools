import { Plus } from "lucide-react";
import { handle } from "@pe/agent-contracts/handle";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { module as ops } from "../ops/route";
import { field } from "@pe/agent-contracts/route";
import { route, scrollBody } from "@pe/web-kernel/route";

/*
 * Map slice 4's falsifiers for verbs (docs/features/routes/MAP.md). The three `@ts-expect-error`
 * lines are proved by `tsc`: each goes red (TS2578, unused directive) the moment the error it
 * expects stops being one.
 */
const directory = ops.data.directory;
const declare = (placed: {
  band?: readonly "read"[];
  pane?: readonly "read"[];
  head?: readonly "read"[];
  foot?: readonly "read"[];
}) =>
  route({
    key: "verbs-probe",
    name: "Verbs probe",
    needs: "browser",
    directory,
    fields: { note: field(z.string(), "", "query") },
    verbs: { read: { handle: handle("families.read"), label: "Read" } },
    band: placed.band,
    panes: {
      main: {
        title: "Probe",
        purpose: "Verb placement",
        verbs: placed.pane,
        slots: { head: placed.head, foot: placed.foot },
        body: "scroll",
        draw: (ctx) => {
          // A declared id and a kernel id are verbs of this route.
          void ctx.verb("read").run;
          void ctx.verb("findings.say").run;
          // @ts-expect-error `nope` is not a verb this route declared.
          void ctx.verb("nope");
          return scrollBody(null);
        },
      },
    },
  });

test("a verb is in the band or in exactly one pane, or route() throws", () => {
  expect(declare({ band: ["read"] }).data).toMatchObject({
    band: ["read"],
    panes: { main: { verbs: [] } },
  });
  expect(declare({ pane: ["read"] }).data).toMatchObject({
    band: [],
    panes: { main: { verbs: ["read"] } },
  });
  expect(() => declare({})).toThrow('verb "read" is in neither the band nor a pane');
  expect(() => declare({ band: ["read"], pane: ["read"] })).toThrow(
    'verb "read" is placed more than once',
  );
});

test("a verb in a pane's head or foot slot is placed there, once, and on the wire", () => {
  for (const at of ["head", "foot"] as const) {
    expect(declare({ [at]: ["read"] }).data).toMatchObject({
      band: [],
      panes: { main: { verbs: ["read"] } },
    });
    expect(() => declare({ band: ["read"], [at]: ["read"] })).toThrow(
      'verb "read" is placed more than once',
    );
    expect(() => declare({ pane: ["read"], [at]: ["read"] })).toThrow(
      'verb "read" is placed more than once',
    );
  }
  expect(() => declare({ head: ["read"], foot: ["read"] })).toThrow(
    'verb "read" is placed more than once',
  );
});

test("a pane slot holds no reviewed verb", () => {
  const reviewed = () =>
    route({
      key: "verbs-slot-review",
      name: "Slot review",
      needs: "browser",
      directory,
      fields: {},
      verbs: {
        apply: {
          handle: handle("sheet.apply"),
          label: "Apply",
          present: () => "Apply",
        },
      },
      panes: {
        main: {
          title: "Slot",
          purpose: "Slot",
          // @ts-expect-error a reviewed verb draws its review on the band or in a body, not a slot.
          slots: { head: ["apply"] },
          body: "scroll",
          draw: () => scrollBody(null),
        },
      },
    });
  expect(reviewed).toThrow('verb "apply" has a review, so no pane slot holds it');
});

test("a link reveals one of its route's own panes, or route() throws", () => {
  const linking = (reveals: string) => () =>
    route({
      key: "verbs-slot-reveal",
      name: "Slot reveal",
      needs: "browser",
      directory,
      fields: {},
      panes: {
        main: {
          title: "Slot",
          purpose: "Slot",
          slots: { head: [{ label: "Go", icon: Plus, to: { to: "." }, reveals }] },
          body: "scroll",
          draw: () => scrollBody(null),
        },
      },
    });
  expect(linking("main")).not.toThrow();
  expect(linking("chat")).toThrow('link "Go" reveals "chat", no pane of this route');
  expect(linking("")).toThrow('link "Go" reveals "", no pane of this route');
});

test("a verb's handle is a catalog key, and a planned handle says how its review reads", () => {
  const typo = () =>
    route({
      key: "verbs-typo",
      name: "Typo",
      needs: "browser",
      directory,
      fields: {},
      verbs: {
        // @ts-expect-error `families.reed` is no command or route in the generated table.
        push: { handle: handle("families.reed"), label: "Push" },
        // @ts-expect-error `sheet.apply` has a plan, so its verb must declare `present`.
        apply: { handle: handle("sheet.apply"), label: "Apply" },
      },
      band: ["push", "apply"],
      panes: {
        main: { title: "Typo", purpose: "Typo", body: "scroll", draw: () => scrollBody(null) },
      },
    });
  expect(typo).toThrow("No command or route: families.reed");
});

test("the wire says who draws each verb, its effect, and whether it is reviewed", () => {
  // `/ops`: a receipt control carries its own effect, never a Read's.
  expect(ops.data.verbs["action.cancel"]).toMatchObject({
    entry: "action.cancel",
    effect: "SessionWrite",
    review: "none",
  });
  expect(ops.data.verbs.run).toMatchObject({
    entry: "ops.read",
    effect: handle("ops.read").effect,
  });
});
