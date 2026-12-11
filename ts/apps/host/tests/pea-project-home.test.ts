/**
 * Pea's `read_document` names its project through the real host (ADR 0064): Pea's lookup
 * (`documentProjectHome`) resolves the open document, then reads its project tier from the host's
 * settings-tiers read, over a real socket. Mutant: return the user tier's home in
 * `documentProjectHome` and the first assertion fails.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { withInvocationContext } from "@pe/runtime/context";
import { documentProjectHome } from "../../../packages/mcps/src/pea/index.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { fakeT3RunSource } from "./t3-run-source.ts";
import {
  callRouteOver,
  detachedBridge,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { serveRoutes } from "./real-server.ts";

afterEach(() => vi.unstubAllEnvs());

test("Pea resolves an open document's project home through the host, and none for an unbound one", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "pe-pea-project-home-"));
  const firm = join(root, "Shared", "Standards", "Pe.Tools");
  const project = join(root, "Shared", "Project One");
  await Promise.all(
    [firm, project, join(root, "User")].map((dir) => mkdir(dir, { recursive: true })),
  );
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(root, "User"));
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  const bound = fixtureDocumentKey("project-one");
  const unbound = fixtureDocumentKey("project-two");
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const bridge = detachedBridge({
    list: Effect.succeed([
      sessionView({
        sessionId: "own-session",
        connected: true,
        state: {
          openDocuments: [
            {
              key: bound,
              openId: "one",
              fence: fixtureFence({ openId: "one" }),
              projectHome: "Project One",
            },
            { key: unbound, openId: "two", fence: fixtureFence({ openId: "two" }) },
          ],
        },
      }),
    ]),
  });
  const t3 = fakeT3RunSource();
  const server = await serveRoutes(
    callRouteOver(journal).pipe(Layer.provide(testHostInputs)),
    bridge,
    undefined,
    undefined,
    t3.resolve,
  );
  onTestFinished(async () => {
    await server.close();
    await journal.close();
  });
  const asPea = <T>(run: () => Promise<T>) =>
    withInvocationContext(
      { hostBaseUrl: server.base, headers: t3.bearerHeaders({ thread: "thread-1", turn: null }) },
      run,
    );

  expect(await asPea(() => documentProjectHome(bound, server.base))).toBe(
    join(project, "Pe.Tools"),
  );
  expect(await asPea(() => documentProjectHome(unbound, server.base))).toBeNull();
});
