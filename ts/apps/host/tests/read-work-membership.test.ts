import { siblingWork } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { memoryLanding } from "@pe/runtime";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, readWorks, workKeySchema } from "@pe/host-contracts/agent";
import { evaluate, leaf, read, workInput } from "@pe/host-internal/reads/evaluator";
import { workRead } from "@pe/host-internal/reads/work";
import { RouteWorkspace } from "@pe/runtime";
import { hostTimeline } from "../src/reads/work-timeline.ts";

test("read members are deduplicated Work leaves, including absent Work, never unread Works", async () => {
  const ducts = bindWork("duct-systems", documentKeySchema.parse("one")),
    fans = siblingWork(ducts, "fans"),
    rooms = siblingWork(ducts, "rooms"),
    schedules = siblingWork(ducts, "schedules");
  const schema = z.object({ n: z.number() });
  const definition = read("membership-proof", {
    input: workKeySchema,
    output: z.literal(true),
    async run(ctx, scope) {
      await ctx.read(workRead("duct-systems", schema), scope);
      await ctx.read(workRead("fans", schema), siblingWork(scope, "fans"));
      await ctx.read(workInput, { owner: "duct-systems", scope });
      // The input port dispatches by name, including an equivalent leaf from a bundled read.
      await ctx.read(leaf(workInput.name, workInput.input, workInput.output, workInput.dep), {
        owner: "rooms",
        scope: rooms,
      });
      return true as const;
    },
  });
  const value = await evaluate(definition, ducts, {
    evaluation: "fixture",
    origin: { kind: "fixture", name: "membership" },
    revision: () => 0,
    take: async (name, args) => {
      if (name !== "work") throw Error(`Unexpected input ${name}`);
      const { owner } = workInput.input.parse(args);
      return owner === "fans" ? null : { doc: { n: 1 }, revision: 1 };
    },
  });
  expect(value.works).toEqual([ducts, fans, rooms]);
  expect(value.works).not.toContainEqual(schedules);
  // A reader learns the same members from the answer's deps alone.
  expect(readWorks(value.deps)).toEqual(expect.arrayContaining([ducts, fans, rooms]));
  expect(readWorks(value.deps)).toHaveLength(3);
});

test("document Timeline reaches registered Works at that document without route owners", async () => {
  const saved = new Map<string, unknown>();
  const workspace = new RouteWorkspace({
    registrations: ["fans", "schedules"].map((route) => ({
      spec: {
        route,
        scopeKind: "document" as const,
        title: route,
        description: "Document membership",
        schema: z.object({ n: z.number().default(0) }),
      },
    })),
    store: {
      ...memoryLanding(),
      moveState: async () => {
        throw new Error("Unexpected Work move in this fixture");
      },
      getState: async ({ targetKey }) => saved.get(targetKey),
      setState: async ({ targetKey, value }) => {
        saved.set(targetKey, structuredClone(value));
      },
    },
  });
  const document = bindWork("chat", fixtureDocumentKey("proof/a"));
  if (document.binding !== "document") throw Error("Expected the unsaved document fixture");
  const fans = siblingWork(document, "fans"),
    schedules = siblingWork(document, "schedules");
  const other = bindWork("fans", fixtureDocumentKey("proof/b"));
  for (const key of [fans, schedules, other]) {
    await workspace.view(key, key.route);
    expect(
      await workspace.write(
        key,
        key.route,
        { kind: "human", via: "local" },
        {
          kind: "apply",
          expectedRevision: 0,
          press: crypto.randomUUID(),
          label: key.route,
          patches: [{ path: ["n"], value: 1 }],
        },
        async () => [],
      ),
    ).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const timeline = hostTimeline(workspace, async () => []);
  const shown = await timeline.read([], "human", document);
  expect(shown.undo).toMatchObject({ work: schedules });
  expect(
    shown.rows.filter((row) => "work" in row && row.work).map((row) => "work" in row && row.work),
  ).toEqual(expect.arrayContaining([fans, schedules]));
  expect(
    shown.rows.some(
      (row) =>
        "work" in row && row.work?.binding === "document" && row.work.target === other.target,
    ),
  ).toBe(false);
  expect(
    await timeline.step(
      { direction: "undo", works: [], document, expected: shown.undo! },
      { kind: "human", via: "local" },
      "human",
    ),
  ).toMatchObject({ ok: true });
  expect((await workspace.view(schedules, "schedules"))!.doc).toEqual({ n: 0 });
});
