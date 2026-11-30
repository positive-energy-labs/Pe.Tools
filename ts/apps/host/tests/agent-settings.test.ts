import { Deferred, Effect, Fiber, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, test, vi } from "vite-plus/test";
import { makeAgentSettingsDoor, type T3SettingsClient } from "../src/engine/agent-settings.ts";
import type { ProviderRuntime } from "../src/engine/provider-wire.ts";
import type { ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import { addPeHttpRoutes, peApiErrorsLayer } from "../src/pe-routes.ts";
import { httpProblems } from "../src/http-problems.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { contextHeaders } from "./callers.ts";
import { effectTest, settle } from "./effect-test.ts";

effectTest("reads gateway model auth per row and refreshes the cached reading", () =>
  Effect.gen(function* () {
    const gateway = "https://gateway.test";
    let firm = gateway;
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        data: [
          {
            id: "shared-model",
            supported_endpoints: ["/v1/responses"],
            metadata: { provider: { id: "stored", requires_client_auth: false } },
          },
          {
            id: "shared-model",
            supported_endpoints: ["/v1/responses"],
            metadata: {
              provider: { id: "pass-through", requires_client_auth: true },
              locked: false,
            },
          },
          { id: "locked-model", metadata: { locked: true } },
          { id: "malformed-lock", metadata: { locked: null } },
          { id: "other-model", supported_endpoints: "unknown", metadata: { provider: null } },
        ],
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => request.mockRestore()));
    let override = "direct";
    const wire = { providerInstances: { "pea-claude": { driver: "claudeAgent" } } };
    const reason = "The gateway lists no matching model that works without signing in.";
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => ({
        list: () => Effect.succeed([]),
        act: () => Effect.void,
        installation: () => Effect.succeed(undefined),
        signIn: () => Effect.succeed(undefined),
        inference: {
          gateway: () => Effect.succeed({ override, firm }),
          setGateway: (value) =>
            Effect.sync(() => {
              override = value;
            }),
          applied: (id) =>
            id === "pea-claude" && firm && override !== "direct"
              ? { gateway: firm, credential: "gateway-key" }
              : undefined,
          pending: () => false,
          modelUnavailableReasons: () => Effect.succeed(new Map([["pea-claude", reason]])),
        },
      }),
    );
    const direct = yield* door.read();
    expect(direct).not.toHaveProperty("gatewayModels");
    expect(direct.providers?.find(({ id }) => id === "pea-claude")).not.toHaveProperty("inference");
    expect(request).not.toHaveBeenCalled();
    override = "";
    firm = "";
    expect(yield* door.read()).not.toHaveProperty("gatewayModels");
    expect(request).not.toHaveBeenCalled();

    firm = gateway;
    const [first, concurrent] = yield* Effect.all([door.read(), door.read()], { concurrency: 2 });
    expect(concurrent).toEqual(first);
    expect(
      first.providers?.find(({ id }) => id === "pea-claude")?.inference?.modelUnavailableReason,
    ).toBe(reason);
    expect(first.gatewayModels).toEqual({
      gateway,
      models: [
        {
          id: "shared-model",
          providerId: "stored",
          requiresClientAuth: false,
          endpoints: ["/v1/responses"],
        },
        {
          id: "shared-model",
          providerId: "pass-through",
          requiresClientAuth: true,
          locked: false,
          endpoints: ["/v1/responses"],
        },
        { id: "locked-model", locked: true },
        { id: "malformed-lock", locked: "malformed" },
        { id: "other-model" },
      ],
    });
    expect(request).toHaveBeenCalledWith(
      "https://gateway.test/v1/models",
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "manual" }),
    );
    expect(yield* door.read()).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);

    yield* TestClock.adjust("1 minute");
    request.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Error("aborted")), { once: true });
        }),
    );
    const timed = yield* Effect.forkChild(door.read());
    yield* TestClock.adjust("2 seconds");
    const { gatewayModels: _, ...withoutGatewayModels } = first;
    expect(yield* Fiber.join(timed)).toEqual(first);
    expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    expect(yield* door.read()).toEqual(first);
    expect(request).toHaveBeenCalledTimes(2);
    yield* TestClock.adjust("13 seconds");
    request.mockImplementation(async () => new Response(null, { status: 503 }));
    expect(yield* door.read()).toEqual(withoutGatewayModels);

    // A redirect and an endless body both end with the response body cancelled.
    const cancelled = vi.fn();
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(600_000)),
        cancel: cancelled,
      });
    for (const [status, calls] of [
      [302, 1],
      [200, 2],
    ] as const) {
      yield* TestClock.adjust("1 minute");
      request.mockImplementation(async () => new Response(endless(), { status }));
      expect(yield* door.read()).toEqual(withoutGatewayModels);
      expect(cancelled).toHaveBeenCalledTimes(calls);
    }
  }),
);

effectTest(
  "projects Pe Codex setup through install, retry, and update",
  Effect.fnUntraced(function* () {
    let source: "pe" | "path" | undefined;
    let installation: ProviderInstallation | undefined;
    const port = {
      list: () => Effect.succeed([]),
      act: () => Effect.void,
      installation: () => Effect.die("Pe owns the install state in existing mode"),
      signIn: () => Effect.succeed(undefined),
      codexSetup: () => ({ source, installation }),
    } satisfies ProviderRuntime;
    const wire = { providerInstances: { codex: { driver: "codex", enabled: true } } };
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => port,
    );
    const codex = door
      .read()
      .pipe(Effect.map((snapshot) => snapshot.providers?.find(({ id }) => id === "codex")));

    expect(yield* codex).toMatchObject({ canInstall: true, canUpdate: false });
    installation = {
      phase: "downloading",
      operationId: "install-attempt",
      downloadedBytes: 0,
      totalBytes: null,
      version: null,
      installedVersion: null,
      canRemove: false,
      message: "Downloading Codex.",
    };
    expect(yield* codex).toMatchObject({ installation });
    installation = { ...installation, phase: "failed", message: "The checksum did not match." };
    expect(yield* codex).toMatchObject({ canInstall: true, installation });
    source = "pe";
    installation = { ...installation, phase: "succeeded", message: "Codex installed." };
    expect(yield* codex).toMatchObject({ canInstall: false, canUpdate: true, installation });
    installation = undefined;
    expect(yield* codex).toMatchObject({ canInstall: false, canUpdate: true });
    source = "path";
    expect(yield* codex).toMatchObject({ canInstall: false, canUpdate: false });
  }),
);

effectTest(
  "projects only agent settings and round-trips a field update",
  Effect.fnUntraced(function* () {
    let settings = {
      responseStreamingMode: "paragraph",
      defaultTheme: "private UI setting",
      providerInstances: {},
    };
    const client = {
      getSettings: () => Effect.sync(() => settings),
      updateSettings: vi.fn<T3SettingsClient["updateSettings"]>(({ patch }) =>
        Effect.sync(() => {
          settings = { ...settings, ...patch };
          return settings;
        }),
      ),
    } satisfies T3SettingsClient;
    const door = yield* makeAgentSettingsDoor(client);

    expect((yield* door.read()).values).toEqual({ responseStreamingMode: "paragraph" });
    const changed = yield* door.act({
      kind: "field",
      path: ["responseStreamingMode"],
      value: "turn",
    });
    expect(client.updateSettings).toHaveBeenCalledWith({
      patch: { responseStreamingMode: "turn" },
    });
    expect(changed.values).toEqual({ responseStreamingMode: "turn" });
    expect(yield* door.read()).toEqual(changed);
    expect(JSON.stringify(changed)).not.toContain("private UI setting");

    expect(
      yield* Effect.flip(door.act({ kind: "field", path: ["defaultTheme"], value: "other" })),
    ).toMatchObject({ _tag: "AgentSettingsRefusal", problem: "invalid-field" });
    expect(client.updateSettings).toHaveBeenCalledTimes(1);
  }),
);

effectTest(
  "stores the gateway through Pe policy and redacts a personal provider key",
  Effect.fnUntraced(function* () {
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 503 }));
    yield* Effect.addFinalizer(() => Effect.sync(() => request.mockRestore()));
    let override = "";
    const codex = { driver: "codex", enabled: true };
    const wire = { providerInstances: { codex } };
    const updateSettings = vi.fn<T3SettingsClient["updateSettings"]>(
      ({ providerInstanceMutation }) =>
        Effect.sync(() => {
          expect(providerInstanceMutation).toMatchObject({
            operation: "upsert",
            instanceId: "codex",
            instance: { environment: [{ name: "OPENAI_API_KEY", sensitive: true }] },
          });
          return {
            providerInstances: {
              codex: {
                ...codex,
                environment: [{ name: "OPENAI_API_KEY", value: "", valueRedacted: true }],
              },
            },
          };
        }),
    );
    const port = {
      list: () => Effect.succeed([]),
      act: () => Effect.void,
      installation: () => Effect.succeed(undefined),
      signIn: () => Effect.succeed(undefined),
      inference: {
        gateway: () => Effect.sync(() => ({ override, firm: "https://firm.test" })),
        setGateway: (value) =>
          Effect.sync(() => {
            override = value;
          }),
        applied: (id) =>
          id === "codex" ? { gateway: "https://firm.test", credential: "gateway-key" } : undefined,
        pending: () => override !== "",
      },
    } satisfies ProviderRuntime;
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings },
      () => port,
    );
    const changed = yield* door.act({
      kind: "field",
      path: ["inferenceGateway"],
      value: "https://machine.test",
    });
    expect(changed.values.inferenceGateway).toBe("https://machine.test");
    expect(changed.providers?.find(({ id }) => id === "codex")?.inference).toEqual({
      credential: "gateway-key",
      gateway: "https://firm.test",
      pending: true,
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(
      yield* Effect.flip(
        door.act({
          kind: "set-environment",
          instanceId: "codex",
          name: "OPENAI_BASE_URL",
          value: "https://bypass.test",
          secret: false,
        }),
      ),
    ).toMatchObject({ problem: "invalid-field" });
    const result = yield* door.act({
      kind: "set-environment",
      instanceId: "codex",
      name: "openai_api_key",
      value: "personal-fixture",
      secret: false,
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("personal-fixture");
  }),
);

effectTest(
  "redacts secrets and preserves sibling fields when replacing a provider instance",
  Effect.fnUntraced(function* () {
    const current = {
      driver: "antigravity",
      displayName: "Office",
      enabled: true,
      environment: [{ name: "PRIVATE", value: "", sensitive: true, valueRedacted: true }],
      config: {
        authMethod: "gemini-api-key",
        apiKey: "redacted fixture marker",
        hiddenFutureField: "keep",
      },
    };
    const wire = () => ({ providerInstances: { office: current } });
    const client = {
      getSettings: () => Effect.sync(wire),
      updateSettings: vi.fn<T3SettingsClient["updateSettings"]>(({ providerInstanceMutation }) =>
        Effect.sync(() => {
          expect(providerInstanceMutation).toEqual({
            operation: "upsert",
            instanceId: "office",
            instance: { ...current, config: { ...current.config, gcpProject: "office-project" } },
          });
          Object.assign(current.config, { gcpProject: "office-project" });
          return wire();
        }),
      ),
    } satisfies T3SettingsClient;
    const door = yield* makeAgentSettingsDoor(client);
    const before = yield* door.read();
    expect(before.instances).toEqual([
      {
        id: "office",
        driver: "antigravity",
        label: "Office",
        values: { authMethod: "gemini-api-key", apiKey: true },
      },
    ]);
    expect(JSON.stringify(before)).not.toContain("redacted fixture marker");
    const changed = yield* door.act({
      kind: "field",
      instanceId: "office",
      path: ["gcpProject"],
      value: "office-project",
    });
    expect(changed.instances[0]?.values.gcpProject).toBe("office-project");
    expect(client.updateSettings).toHaveBeenCalledTimes(1);
  }),
);

effectTest(
  "refuses overlapping provider writes and admits a later write",
  Effect.fnUntraced(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const wire = { providerInstances: {} };
    const updateSettings = vi.fn(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as(wire),
      ),
    );
    const door = yield* makeAgentSettingsDoor({
      getSettings: () => Effect.succeed(wire),
      updateSettings,
    });
    const write = door.act({ kind: "remove-instance", instanceId: "office" });
    const first = yield* Effect.forkChild(write);
    yield* Deferred.await(started);
    expect(yield* Effect.flip(write)).toMatchObject({
      _tag: "AgentSettingsRefusal",
      problem: "busy",
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(first);
    yield* write;
    expect(updateSettings).toHaveBeenCalledTimes(2);
  }),
);
test("the settings HTTP door maps invalid input and a missing instance to 400 and 409", async () => {
  const wire = { providerInstances: {} };
  const door = await settle(
    makeAgentSettingsDoor({
      getSettings: () => Effect.succeed(wire),
      updateSettings: () => Effect.succeed(wire),
    }),
  );
  const app = HttpRouter.toWebHandler(
    HttpRouter.use((router) =>
      addPeHttpRoutes(
        router,
        { pe: async () => new Response(null, { status: 404 }) },
        undefined,
        door,
      ),
    ).pipe(
      Layer.provide(httpProblems),
      Layer.provide(
        requestIdentityLayer({
          port: () => 5180,
          frontendOrigin: Effect.succeed(undefined),
          share: {
            observe: () => {},
            read: async () => ({
              allowRemoteAdministration: false,
              desired: "off",
              state: "unknown",
              url: null,
              refusal: null,
              callers: [],
              refused: [],
            }),
          },
        }).pipe(Layer.provide(peApiErrorsLayer)),
      ),
    ),
    { disableLogger: true },
  );
  const post = (body: string) =>
    app.handler(
      new Request("http://127.0.0.1:5180/pe/agent-settings", {
        method: "POST",
        headers: {
          host: "127.0.0.1:5180",
          "content-type": "application/json",
          ...contextHeaders(),
        },
        body,
      }),
    );
  try {
    const malformed = await post("{");
    expect(malformed.status, await malformed.text()).toBe(400);
    expect(
      (await post(JSON.stringify({ kind: "field", path: ["defaultTheme"], value: "other" })))
        .status,
    ).toBe(400);
    expect(
      (
        await post(
          JSON.stringify({
            kind: "field",
            instanceId: "missing",
            path: ["apiKey"],
            value: "secret",
          }),
        )
      ).status,
    ).toBe(409);
  } finally {
    await app.dispose();
  }
});
