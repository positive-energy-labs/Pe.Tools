import { memoryLanding } from "../src/route-workspace.ts";
import { fixtureDocumentKey } from "../../agent-contracts/tests/document-fixture.ts";
/** ADR 0030 rule 9: one stored Work, one handle, however the caller spelled its key. */
import { expect, test } from "vite-plus/test";
import { isDeepStrictEqual } from "node:util";
import {
  address,
  bindWork,
  catalogWorkSpecs,
  workHandle,
  type RouteStateSpec,
} from "@pe/agent-contracts";
import type { z } from "zod";
import { RouteWorkspace } from "../src/route-workspace.ts";

test("a Page-less catalog owner returns its one canonical handle after the store moves Work", async () => {
  const state = new Map<string, unknown>();
  const landing = memoryLanding();
  const makeWorkspace = () =>
    new RouteWorkspace({
      registrations: [
        { spec: catalogWorkSpecs["parameter-links"] as unknown as RouteStateSpec<z.ZodType> },
      ],
      store: {
        getState: async ({ targetKey, route }) =>
          structuredClone(state.get(`${targetKey}\0${route}`)),
        ...landing,
        moveState: async ({ lineages, moves }) => {
          const ready = moves.every(
            ({ fromTargetKey, toTargetKey, route, expectedSource }) =>
              state.get(`${toTargetKey}\0${route}`) == null &&
              isDeepStrictEqual(state.get(`${fromTargetKey}\0${route}`), expectedSource),
          );
          for (const { fromTargetKey, toTargetKey, route } of ready ? moves : []) {
            state.set(`${toTargetKey}\0${route}`, state.get(`${fromTargetKey}\0${route}`));
            state.delete(`${fromTargetKey}\0${route}`);
          }
          if (ready) landing.land(lineages);
          return ready;
        },
        setState: async ({ targetKey, route, value }) =>
          void state.set(`${targetKey}\0${route}`, value),
      },
    });
  const module = makeWorkspace();
  const open = { session: "s", openId: "o" };
  const unsaved = bindWork("parameter-links", fixtureDocumentKey(open));
  const staged = await module.apply(
    unsaved,
    "parameter-links",
    { kind: "pea", thread: "test-thread" },
    [{ path: ["assignments", "a1"], value: { edit: { value: { definitionId: "d1" } } } }],
    0,
  );
  expect(staged).toMatchObject({ ok: true, handle: workHandle(unsaved, 1) });

  const saved = bindWork("parameter-links", fixtureDocumentKey(address("C:/Jobs/A.rvt")));
  expect(await module.read(saved, "parameter-links")).toBeNull();
  await module.applyDocumentLineage(
    [
      {
        id: "save-as#1",
        from: fixtureDocumentKey(open),
        to: fixtureDocumentKey(address("C:/Jobs/A.rvt")),
      },
    ],
    () => {},
  );
  const reloaded = makeWorkspace();
  const read = await reloaded.read(saved, "parameter-links");
  expect(read).toMatchObject({
    revision: 1,
    doc: { assignments: { a1: { edit: { value: { definitionId: "d1" } } } } },
  });
  expect(read?.handle).toEqual(workHandle(saved, 1));
  expect(read?.handle.key).not.toHaveProperty("from");
  expect((await reloaded.readRaw(read!.handle.key, "parameter-links"))?.handle).toEqual(
    read?.handle,
  );

  const fed: unknown[] = [];
  const acks: unknown[] = [];
  const stop = reloaded.observeFeed(
    saved,
    (value) => fed.push(value),
    (ack) => acks.push(ack.key),
    () => {},
  );
  await reloaded.apply(
    saved,
    "parameter-links",
    { kind: "pea", thread: "test-thread" },
    [{ path: ["assignments", "a2"], value: { edit: { value: { definitionId: "d1" } } } }],
    1,
  );
  stop();
  expect(fed).toMatchObject([{ revision: 1, handle: read?.handle }]);
  expect(acks).toEqual([read?.handle.key]);
});
