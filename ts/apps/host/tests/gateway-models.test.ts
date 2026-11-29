import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";
import { catalogModels } from "../src/engine/engine.ts";
import {
  gatewayModelConfig,
  gatewayModelRefusal,
  makeGatewayModelReader,
  offerGatewayModels,
  type GatewayModelRoute,
} from "../src/engine/gateway-models.ts";
import { effectTest } from "./effect-test.ts";

const codex = "/v1/responses";
const claude = "/v1/messages";
const wireRow = (
  id: string,
  endpoints: string[] | undefined,
  requiresClientAuth: boolean | undefined,
  locked?: unknown,
) => ({
  id,
  supported_endpoints: endpoints,
  metadata: {
    provider: { id: "test-provider", requires_client_auth: requiresClientAuth },
    ...(locked === undefined ? {} : { locked }),
  },
});

effectTest("offers exact gateway models on the applied endpoint and credential", () =>
  Effect.gen(function* () {
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        data: [
          wireRow("gpt-6.2-sol", [codex], false),
          wireRow("gpt-6.2-sol", [codex], true),
          wireRow("claude-sonnet-5-5", [claude], true),
          wireRow("claude-opus-5-5", [claude], true, false),
          wireRow("locked", [codex], false, true),
          wireRow("unknown-auth", [codex], undefined),
          wireRow("unknown-endpoint", undefined, false),
          wireRow("malformed-lock", [codex], false, "true"),
          wireRow("wrong-endpoint", [claude], false),
          wireRow("openai/gpt-5.6-luna", [codex, claude], false),
        ],
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => request.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const reading = yield* read("https://gateway.test");
    const models = (slugs: readonly string[]) => slugs.map((slug) => ({ slug, name: slug }));
    const raw = catalogModels([
      {
        instanceId: "codex",
        enabled: true,
        models: models([
          "gpt-5.6-sol",
          "gpt-6.2-sol",
          "locked",
          "unknown-auth",
          "unknown-endpoint",
          "malformed-lock",
          "wrong-endpoint",
          "gpt-5.6-luna",
        ]),
      },
      {
        instanceId: "pea-claude",
        enabled: true,
        models: models(["claude-opus-5-5", "claude-sonnet-5-5"]),
      },
    ]);
    const routes = (credential: GatewayModelRoute["credential"]) =>
      new Map<string, GatewayModelRoute>([
        ["codex", { endpoint: codex, credential }],
        ["pea-claude", { endpoint: claude, credential }],
      ]);
    const names = (offered: typeof raw) =>
      offered.map(({ instanceId, model }) => [instanceId, model]);
    expect(names(offerGatewayModels(raw, routes("gateway-key"), reading))).toEqual([
      ["codex", "gpt-6.2-sol"],
    ]);
    for (const credential of ["subscription", "personal-key"] as const) {
      expect(names(offerGatewayModels(raw, routes(credential), reading))).toEqual([
        ["codex", "gpt-6.2-sol"],
        ["pea-claude", "claude-opus-5-5"],
        ["pea-claude", "claude-sonnet-5-5"],
      ]);
    }
    const codexRoute = { endpoint: codex, credential: "gateway-key" } as const;
    const claudeRoute = { endpoint: claude, credential: "gateway-key" } as const;
    const local = { customModels: [{ slug: "local-model", name: "Local" }], binaryPath: "codex" };
    const registered = gatewayModelConfig(local, codexRoute, reading);
    expect(registered).toEqual({
      ...local,
      customModels: [...local.customModels, "gpt-6.2-sol"],
      peaGatewayModelIds: ["gpt-6.2-sol"],
    });
    expect(gatewayModelConfig(registered, codexRoute, reading)).toBe(registered);
    expect(gatewayModelConfig(registered, codexRoute, undefined)).toBe(registered);
    expect(gatewayModelConfig(registered, undefined, reading)).toEqual(local);
    expect(gatewayModelConfig(local, claudeRoute, reading)).toBe(local);
    expect(
      gatewayModelConfig(local, { ...claudeRoute, credential: "subscription" }, reading)
        .customModels,
    ).toEqual([...local.customModels, "claude-opus-5-5", "claude-sonnet-5-5"]);
    for (const [model, reason] of [
      ["gpt-5.6-sol", "does not list"],
      ["locked", "locked"],
      ["unknown-auth", "sign-in requirement is unknown"],
      ["unknown-endpoint", "endpoints are unknown"],
      ["malformed-lock", "lock flag is malformed"],
      ["wrong-endpoint", "does not list the model for /v1/responses"],
    ]) {
      expect(gatewayModelRefusal(codexRoute, reading, new Set([model]))).toContain(reason);
    }
    expect(offerGatewayModels(raw, routes("gateway-key"), undefined)).toEqual([]);
    expect(gatewayModelRefusal(codexRoute, undefined, new Set(["gpt-6.2-sol"]))).toContain(
      "did not answer",
    );
  }),
);

effectTest("retries failures in five seconds and bounds reuse of the last good reading", () =>
  Effect.gen(function* () {
    const failure = () => new Response(null, { status: 503 });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => failure());
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const reading = read("https://gateway.test");
    expect(yield* reading).toBeUndefined();
    fetch.mockImplementation(async () =>
      Response.json({ data: [wireRow("gpt-first", [codex], false)] }),
    );
    yield* TestClock.adjust("4 seconds");
    expect(yield* reading).toBeUndefined();
    yield* TestClock.adjust("1 second");
    const good = yield* reading;
    expect(good?.models[0]?.id).toBe("gpt-first");

    yield* TestClock.adjust("59 seconds");
    expect(yield* reading).toBe(good);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockImplementation(async () => failure());
    yield* TestClock.adjust("1 second");
    expect(yield* reading).toBe(good);
    yield* TestClock.adjust("5 seconds");
    expect(yield* reading).toBe(good);
    expect(fetch).toHaveBeenCalledTimes(4);
    yield* TestClock.adjust("10 seconds");
    expect(yield* reading).toBeUndefined();
  }),
);

effectTest(
  "gateway registration ignores reordered rows and appends only new ids in stable order",
  () =>
    Effect.sync(() => {
      const route = { endpoint: codex, credential: "gateway-key" } as const;
      const reading = (ids: string[]) => ({
        gateway: "https://gateway.test",
        models: ids.map((id) => ({
          id,
          endpoints: [codex],
          requiresClientAuth: false,
        })),
      });
      const existing = {
        customModels: ["personal-model", "gpt-z", "gpt-x"],
        peaGatewayModelIds: ["gpt-z", "gpt-x"],
      };
      expect(gatewayModelConfig(existing, route, reading(["gpt-x", "gpt-z"]))).toBe(existing);
      expect(gatewayModelConfig(existing, route, reading(["gpt-b", "gpt-x", "gpt-a"]))).toEqual({
        customModels: ["personal-model", "gpt-x", "gpt-a", "gpt-b"],
        peaGatewayModelIds: ["gpt-x", "gpt-a", "gpt-b"],
      });
    }),
);
