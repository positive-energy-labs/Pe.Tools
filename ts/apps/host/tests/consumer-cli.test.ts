import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { SdkDriver } from "../src/sdk-session.ts";
import { nativeReadRoot } from "../src/app.ts";
import { test, expect, vi } from "vite-plus/test";
import { Context, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { RevitBridge } from "@pe/host-internal/bridge";
import { fixtureNative } from "./fixture-native.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opsCatalogRoute } from "../src/ops-catalog.ts";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/mcps/product-operations";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { createCapabilityCatalogSource } from "@pe/mcps";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";

test("missing or ambiguous bridge keeps generated discovery metadata and reports availability separately", async () => {
  const sdk = vi.fn(async () => {
    throw new Error("SDK discovery should not run without a bridge attachment");
  });
  const dir = await mkdtemp(join(tmpdir(), "consumer-discovery-"));
  const native = await fixtureNative(dir);
  const bridge = native.bridge;
  const web = HttpRouter.toWebHandler(
    opsCatalogRoute(() => Effect.die("not navigation"))
      .pipe(
        nativeReadRoot(
          Layer.succeed(SdkDriver, () =>
            Effect.tryPromise({ try: () => sdk(), catch: (error) => error }),
          ),
        ),
      )
      .pipe(Layer.provideMerge(Layer.succeed(RevitBridge, bridge))),
    { disableLogger: true },
  );
  try {
    const response = await web.handler(
      new Request("http://host/ops"),
      Context.make(RequestIdentity, admittedRequestIdentity({ kind: "human", via: "local" }, {})),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      operations: [
        ...hostOpCatalog.filter((op) => !isTsOnlyOperationKey(op.key)),
        ...tsOnlyOperationCatalog,
      ],
      bridgeCatalogError: "No Revit session is connected to the bridge.",
    });
    expect(sdk).not.toHaveBeenCalled();
    expect(native.calls).toEqual([]);
    // Discovery retains schemas, explicit effects and shared product capabilities without a bridge.
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === "/ops"
        ? web.handler(
            new Request(url),
            Context.make(
              RequestIdentity,
              admittedRequestIdentity({ kind: "human", via: "local" }, {}),
            ),
          )
        : Response.json({ result: { recents: [] } });
    });
    const source = createCapabilityCatalogSource({
      hostBaseUrl: "http://host",
      registrations: [],
      heldMachine: () => {
        throw Error("No held census in this fixture");
      },
      machine: async () => machineFixture(),
    });
    const catalog = await source.read();
    expect(catalog.bridgeSessionId).toBeUndefined();
    expect(catalog.sources.catalog).toMatchObject({ state: "unknown", reason: expect.any(String) });
    expect(catalog.capabilities.some((op) => op.key === "op:revit.catalog.loaded-families")).toBe(
      false,
    );
    expect(catalog.capabilities.some((op) => op.key === "op:families.plan")).toBe(false);
    expect(catalog.capabilities).toContainEqual(
      expect.objectContaining({
        key: "op:pod.list",
        effect: "query",
        mutates: false,
      }),
    );
    for (const op of tsOnlyOperationCatalog)
      expect(body.operations.filter((row: { key: string }) => row.key === op.key)).toEqual([op]);

    // The unscoped capability browse stays document-free even with more than one attachment.
    await native.connect();
    await native.connect({}, 43);
    await source.changed({ kind: "connected", sessionId: "arrival" });
    const ambiguous = await source.read();
    expect(ambiguous.sources.catalog?.reason).toContain("Select a Revit session and document");
    expect(ambiguous.capabilities).toEqual(catalog.capabilities);
    expect(ambiguous.bridgeSessionId).toBeUndefined();
    expect(sdk).not.toHaveBeenCalled();
    expect(native.calls).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await web.dispose();
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});
