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
      machine: async () => machineFixture(),
    });
    const catalog = await source.read();
    expect(catalog.bridgeSessionId).toBeUndefined();
    expect(catalog.sources.catalog).toMatchObject({ state: "unknown", reason: expect.any(String) });
    expect(
      catalog.capabilities.find((op) => op.key === "op:revit.catalog.loaded-families"),
    ).toMatchObject({
      needs: "document",
      effect: "query",
      mutates: false,
      input: { type: "object" },
    });
    expect(catalog.capabilities.find((op) => op.key === "op:families.plan")).toMatchObject({
      effect: "query",
      mutates: false,
      principal: expect.arrayContaining(["human", "pea"]),
    });
    expect(catalog.capabilities.filter((op) => op.key === "op:families.plan")).toHaveLength(1);
    for (const op of tsOnlyOperationCatalog)
      expect(body.operations.filter((row: { key: string }) => row.key === op.key)).toEqual([op]);

    // A nonempty attachment inventory enters SDK resolution. Its ambiguity is not catalog absence.
    await native.connect();
    await native.connect({}, 43);
    sdk.mockRejectedValueOnce(Error("Several Revit sessions match; select one."));
    await source.invalidate();
    const ambiguous = await source.read();
    expect(ambiguous.sources.catalog?.reason).toContain("Several Revit sessions match");
    expect(ambiguous.capabilities).toEqual(catalog.capabilities);
    expect(ambiguous.bridgeSessionId).toBeUndefined();
    expect(sdk).toHaveBeenCalledTimes(1);
    expect(native.calls).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await web.dispose();
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});
