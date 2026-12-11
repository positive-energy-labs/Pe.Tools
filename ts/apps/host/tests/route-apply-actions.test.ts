import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { ANY_ROUTE, bindWork, isFileWorkRoute, type Tool } from "@pe/host-contracts/agent";
import { commands, tools } from "@pe/mcps/product-actions";
import { workWriteBoundary } from "../src/work-write-boundary.ts";
import type { CommandExecutor } from "@pe/host-internal/command-executor";
import { crossingOf } from "./callers.ts";
import { detachedBridge, testJournal } from "./effect-test.ts";
import { z } from "zod";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";

// Payload/plan-ticket fixtures belonged to the retired caller-payload boundary.
// Every migrated command must bind executable derivation and refuse foreign Work first.
const writes = Object.entries(commands).filter(([, entry]) => "writeBoundary" in entry);
const registeredTools: readonly Tool[] = Object.values(tools);
const registeredRoute = registeredTools.find((tool) => tool.work?.scopeKind === "document")?.work
  ?.route;
test.each(writes)(
  "%s links derivation and refuses foreign Work without reading evidence",
  async (key, definition) => {
    if (!("writeBoundary" in definition)) throw Error(`${key} has no write boundary`);
    const hooks = definition.writeBoundary;
    const route = hooks.route === ANY_ROUTE ? registeredRoute : hooks.route;
    if (!route) throw Error(`${key} needs a registered Work route`);
    expect(typeof hooks.derive).toBe("function");
    expect(typeof hooks.preview).toBe("function");
    const executor: CommandExecutor = {
      definition,
      prepared: z.unknown(),
      seal: () => {
        throw Error("must not project foreign Work");
      },
      bind: async () => {
        throw Error("must not derive foreign Work");
      },
      run: () => Effect.fail(Error("must not dispatch foreign Work")),
    };
    const bridge = detachedBridge();
    const boundary = workWriteBoundary(executor, bridge);
    const bind = vi.fn((...args: Parameters<typeof boundary.bind>) => boundary.bind(...args));
    const journal = testJournal();
    const ref = fixtureDocumentKey("A/A");
    const documentKey = ref;
    journal.bindCommands({
      probe: async () => null,
      target: async () => documentKey,
      resolve: () => ({ ...boundary, bind }),
    });
    const id = `foreign:${key}`;
    const foreign = {
      id,
      key,
      target: { kind: "document" as const, key: documentKey, fence: fixtureFence({ openId: "A" }) },
      // Forged by hand: `bindWork` mints no document key for a file route.
      input: {
        work: {
          key: { binding: "document", route, target: fixtureDocumentKey("A/B") },
          revision: 1,
        },
      },
    };
    // A file route's Work is a file's: a document-keyed handle for it does not even parse.
    if (isFileWorkRoute(route)) {
      await expect(journal.invoke(foreign, crossingOf())).rejects.toThrow(/"file"/);
      expect(bind).not.toHaveBeenCalled();
      return;
    }
    await journal.invoke(
      {
        id,
        key,
        target: { kind: "document", key: documentKey, fence: fixtureFence({ openId: "A" }) },
        input: {
          work: {
            key: bindWork(route, fixtureDocumentKey("A/B")),
            revision: 1,
          },
        },
      },
      crossingOf(),
    );
    expect(await journal.wait(id)).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { code: "work.target", message: "Work belongs to another document" },
    });
    expect(bind).not.toHaveBeenCalled();
    const missingDerive = { ...definition, writeBoundary: { ...hooks, derive: undefined } };
    expect(() => workWriteBoundary({ ...executor, definition: missingDerive }, bridge)).toThrow(
      "typed derive and preview",
    );
  },
);
