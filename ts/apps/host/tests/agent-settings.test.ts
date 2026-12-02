import { fixtureGatewayLane, fixtureLanes } from "./fixtures/t3-engine/provider.ts";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Semaphore } from "effect";
import { HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, test, vi } from "vite-plus/test";
import { makeAgentSettingsDoor, type T3SettingsClient } from "../src/engine/agent-settings.ts";
import { makeGatewayModelReader } from "../src/engine/gateway-models.ts";
import { checkEngineBrowserPolicy } from "../src/engine/browser-policy.ts";
import type { ProviderRuntime } from "../src/engine/provider-wire.ts";
import type { ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import { addPeHttpRoutes, peApiErrorsLayer } from "../src/pe-routes.ts";
import { httpProblems } from "../src/http-problems.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { contextHeaders } from "./callers.ts";
import { captureLogs, effectTest, settle } from "./effect-test.ts";
import { withSettingsWrite } from "../src/engine/settings-write.ts";

const lanes = () => fixtureLanes;
const codexLane = fixtureLanes[0].lane.id;
const claudeLane = fixtureLanes[1].lane.id;
const baseRuntime = {
  lanes,
  engineInstallation: () => ({ state: "unchecked" as const }),
  list: () => Effect.succeed([]),
  act: () => Effect.void,
  installation: () => Effect.succeed(undefined),
  signIn: () => Effect.succeed(undefined),
} satisfies ProviderRuntime;

effectTest("Settings surfaces the engine's browser only when a machine lock forces it on", () =>
  Effect.gen(function* () {
    const getSettings = () =>
      Effect.succeed({
        enableAgentBrowserAccess: true,
        providerInstances: {},
      });
    const client = { getSettings, updateSettings: () => Effect.die("Unexpected policy write") };
    const locked = yield* checkEngineBrowserPolicy(client, () =>
      Effect.succeed(["enableAgentBrowserAccess"]),
    );
    expect(locked).toBe(true);
    const door = yield* makeAgentSettingsDoor(client, () => ({
      ...baseRuntime,
      browserForcedOnByMachine: locked,
    }));
    expect((yield* door.read()).browserForcedOnByMachine).toBe(true);
    const unlocked = yield* Effect.result(
      checkEngineBrowserPolicy(client, () => Effect.succeed([])),
    );
    expect(unlocked._tag).toBe("Failure");
  }),
);

effectTest("settings diagnostics keep credentials out of thrown failures and logs", () => {
  const marker = ["settings", "diagnostic", "credential", "canary"].join("-");
  const logs = captureLogs();
  return Effect.gen(function* () {
    const engineDefect = () => Effect.die(new Error(marker));
    const settings = () => Effect.succeed({ providerInstances: {} });
    const door = yield* makeAgentSettingsDoor(
      { getSettings: settings, updateSettings: settings },
      () => ({ ...baseRuntime, list: engineDefect, act: engineDefect }),
    );
    const exits = yield* Effect.all([
      Effect.exit(door.read()),
      Effect.exit(door.act({ kind: "check-again", instanceId: codexLane })),
    ]);
    for (const exit of exits) {
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.pretty(exit.cause).includes(marker)).toBe(false);
        expect(Cause.pretty(exit.cause)).toContain("AgentSettingsUnavailable");
      }
    }
    expect(JSON.stringify(logs.lines).includes(marker)).toBe(false);
  }).pipe(Effect.provide(logs.layer));
});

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
    const gatewayReading = yield* makeGatewayModelReader();
    let override = "direct";
    const wire = { providerInstances: { "pea-claude": { driver: "claudeAgent" } } };
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => ({
        ...baseRuntime,
        lanes,
        list: () => Effect.succeed([]),
        act: () => Effect.void,
        installation: () => Effect.succeed(undefined),
        signIn: () => Effect.succeed(undefined),
        inference: {
          gateway: () => Effect.succeed({ override, firm }),
          gatewayReading,
          setGateway: (value) =>
            Effect.sync(() => {
              override = value;
            }),
          setKey: () => Effect.void,
        },
      }),
    );
    const direct = yield* door.read();
    expect(direct).not.toHaveProperty("gatewayProbe");
    expect(direct.providers?.find(({ id }) => id === claudeLane)?.inference?.gateway).toBe("");
    expect(request).not.toHaveBeenCalled();
    override = "";
    firm = "";
    expect(yield* door.read()).not.toHaveProperty("gatewayProbe");
    expect(request).not.toHaveBeenCalled();

    firm = gateway;
    const [first, concurrent] = yield* Effect.all([door.read(), door.read()], { concurrency: 2 });
    expect(concurrent).toEqual(first);
    expect(first.gatewayProbe).toEqual({ gateway, hasModels: true });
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
    const { gatewayProbe: _, ...withoutGatewayModels } = first;
    expect(yield* Fiber.join(timed)).toEqual(withoutGatewayModels);
    expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    expect(yield* door.read()).toEqual(withoutGatewayModels);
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
      ...baseRuntime,
      lanes,
      list: () => Effect.succeed([]),
      act: () => Effect.void,
      installation: () => Effect.die("Pe owns the install state in existing mode"),
      signIn: () => Effect.succeed(undefined),
      codexSetup: () => ({ installation }),
      engineInstallation: () =>
        source
          ? ({ state: "installed", version: "0.159.0" } as const)
          : ({ state: "missing" } as const),
    } satisfies ProviderRuntime;
    const wire = { providerInstances: { [codexLane]: { driver: "codex", enabled: true } } };
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => port,
    );
    const codex = door
      .read()
      .pipe(Effect.map((snapshot) => snapshot.providers?.find(({ id }) => id === codexLane)));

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
    expect(yield* codex).toMatchObject({ installation: { ...installation, message: null } });
    installation = { ...installation, phase: "failed", message: "The checksum did not match." };
    expect(yield* codex).toMatchObject({
      canInstall: true,
      installation: { ...installation, message: "Pea could not install the engine." },
    });
    source = "pe";
    installation = { ...installation, phase: "succeeded", message: "Codex installed." };
    expect(yield* codex).toMatchObject({
      canInstall: false,
      canUpdate: true,
      installation: { ...installation, message: null },
    });
    installation = undefined;
    expect(yield* codex).toMatchObject({ canInstall: false, canUpdate: true });
    source = "path";
    expect(yield* codex).toMatchObject({ canInstall: false, canUpdate: true });
  }),
);

effectTest(
  "saving a general Settings field drops remembered sends for every lane",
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
    const forgetSend = vi.fn<(lane: typeof codexLane) => void>();
    const door = yield* makeAgentSettingsDoor(client, () => ({ ...baseRuntime, forgetSend }));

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
    expect(forgetSend.mock.calls).toEqual([[codexLane], [claudeLane]]);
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
    const wire = { providerInstances: { [codexLane]: { driver: "codex", enabled: true } } };
    const updateSettings = vi.fn<T3SettingsClient["updateSettings"]>(() => Effect.succeed(wire));
    const forgetSend = vi.fn<(lane: typeof codexLane) => void>();
    let savedKey: string | undefined;
    const setKey = vi.fn((_entry: unknown, key?: Secret) =>
      Effect.sync(() => {
        savedKey = key && reveal(key);
      }),
    );
    const refresh = vi.fn(() => Effect.void);
    const port = {
      ...baseRuntime,
      forgetSend,
      act: refresh,
      inference: {
        gatewayReading: () => Effect.succeed(undefined),
        gateway: () => Effect.sync(() => ({ override, firm: "https://firm.test" })),
        setGateway: (value) =>
          Effect.sync(() => {
            override = value;
          }),
        setKey,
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
    expect(forgetSend.mock.calls).toEqual([[codexLane], [claudeLane]]);
    forgetSend.mockClear();
    expect(changed.providers?.find(({ id }) => id === codexLane)?.inference).toEqual({
      credential: "subscription",
      gateway: "",
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(
      yield* Effect.flip(
        door.act({
          kind: "set-environment",
          instanceId: codexLane,
          name: "OPENAI_BASE_URL",
          value: "https://bypass.test",
          secret: false,
        }),
      ),
    ).toMatchObject({ problem: "invalid-field" });
    const result = yield* door.act({
      kind: "set-environment",
      instanceId: codexLane,
      name: "openai_api_key",
      value: "personal-fixture",
      secret: false,
    });
    const [entry] = setKey.mock.calls[0] ?? [];
    expect(entry).toEqual(fixtureLanes[0]);
    expect(savedKey).toBe("personal-fixture");
    expect(updateSettings).not.toHaveBeenCalled();
    expect(forgetSend.mock.calls).toEqual([[codexLane]]);
    yield* door.act({ kind: "check-again", instanceId: claudeLane });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      { kind: "refresh-provider", instanceId: claudeLane },
      "claudeAgent",
    );
    expect(forgetSend.mock.calls).toEqual([[codexLane]]);
    expect(JSON.stringify(result)).not.toContain("personal-fixture");
  }),
);

effectTest("keeps unmanaged instances out of Settings and rejects settings acts for them", () =>
  Effect.gen(function* () {
    const wire = { providerInstances: { cursor: { driver: "cursor", enabled: true } } };
    const updateSettings = vi.fn(() => Effect.succeed(wire));
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings },
      () => baseRuntime,
    );
    const reading = yield* door.read();
    expect(reading.providers?.map(({ id }) => id)).toEqual([codexLane, claudeLane]);
    expect(reading.instances).toEqual([]);
    expect(reading).not.toHaveProperty("creatableDrivers");
    expect(updateSettings).not.toHaveBeenCalled();
  }),
);

effectTest(
  "queues overlapping provider writes",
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
    const door = yield* makeAgentSettingsDoor(
      {
        getSettings: () => Effect.succeed(wire),
        updateSettings,
      },
      () => baseRuntime,
    );
    const write = door.act({ kind: "name-provider", instanceId: codexLane, name: "Office" });
    const first = yield* Effect.forkChild(write);
    yield* Deferred.await(started);
    const second = yield* Effect.forkChild(write);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    expect(updateSettings).toHaveBeenCalledTimes(2);
  }),
);
effectTest("a stalled gateway read times out its save and a queued edit can retry", () =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const started = yield* Deferred.make<void>();
    const wire = { providerInstances: {} };
    const door = yield* makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => ({
        ...baseRuntime,
        providerWrites: () => lock,
        inference: {
          gateway: () => Effect.succeed({ override: "", firm: "" }),
          gatewayReading: () => Effect.succeed(undefined),
          setGateway: () =>
            withSettingsWrite(
              lock,
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            ),
          setKey: () => Effect.void,
        },
      }),
    );
    const at = yield* Clock.currentTimeMillis;
    const saving = yield* door
      .act({ kind: "field", path: ["inferenceGateway"], value: "https://fixture.test" })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    const edit = door.act({ kind: "name-provider", instanceId: codexLane, name: "Office" });
    const waiting = yield* edit.pipe(Effect.forkScoped);
    yield* TestClock.adjust("10 seconds");
    const waiter = yield* Fiber.await(waiting);
    expect(Exit.isFailure(waiter) && Cause.squash(waiter.cause)).toMatchObject({
      stage: "waiting",
    });
    expect((yield* Clock.currentTimeMillis) - at).toBe(10_000);
    yield* TestClock.adjust("35 seconds");
    const holder = yield* Fiber.await(saving);
    expect(Exit.isFailure(holder) && Cause.squash(holder.cause)).toMatchObject({ stage: "saving" });
    expect((yield* Clock.currentTimeMillis) - at).toBe(45_000);
    expect(yield* edit).toBeDefined();
  }),
);

test("the settings HTTP door projects gateway origins and maps invalid input and missing instances", async () => {
  const marker = "fake-gateway-path-fixture";
  const origin = "https://fixture-gateway.test:8443";
  const gateway = `${origin}/${marker}?not-public=fixture`;
  const lane = fixtureGatewayLane("codex", gateway, "gateway-key");
  const wire = {
    providerInstances: {
      [lane.instanceId]: {
        driver: "codex",
        displayName: gateway,
        config: { launchArgs: `--api ${gateway}` },
      },
    },
  };
  const door = await settle(
    makeAgentSettingsDoor(
      { getSettings: () => Effect.succeed(wire), updateSettings: () => Effect.succeed(wire) },
      () => ({
        ...baseRuntime,
        lanes: () => [lane],
        inference: {
          gateway: () =>
            Effect.succeed({
              override: gateway,
              firm: `https://fake-user-info@firm-gateway.test/${marker}`,
            }),
          gatewayReading: () => Effect.succeed({ gateway, models: [] }),
          setGateway: () => Effect.void,
          setKey: () => Effect.void,
        },
      }),
    ),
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
    const returned = await app.handler(
      new Request("http://127.0.0.1:5180/pe/agent-settings", {
        headers: { host: "127.0.0.1:5180", ...contextHeaders() },
      }),
    );
    expect(returned.status).toBe(200);
    const body = await returned.text();
    expect(body.includes(marker)).toBe(false);
    expect(body.includes("fake-user-info")).toBe(false);
    expect(body.includes("not-public")).toBe(false);
    expect(JSON.parse(body)).toMatchObject({
      values: { inferenceGateway: origin },
      gatewayProbe: { gateway: origin, hasModels: false },
      providers: [{ inference: { gateway: origin } }],
      spec: {
        general: expect.arrayContaining([
          expect.objectContaining({
            path: ["inferenceGateway"],
            placeholder: "https://firm-gateway.test",
          }),
        ]),
      },
    });
    const malformed = await post("{");
    expect(malformed.status, await malformed.text()).toBe(400);
    expect(
      (
        await post(
          JSON.stringify({ kind: "create-instance", instanceId: "office", driver: "cursor" }),
        )
      ).status,
    ).toBe(400);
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
import { reveal, type Secret } from "@pe/host-contracts/credential-read";
