import { Deferred, Effect, Fiber, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { makeAgentSettingsDoor, type T3SettingsClient } from "../src/engine/agent-settings.ts";
import { addPeHttpRoutes, peApiErrorsLayer } from "../src/pe-routes.ts";
import { httpProblems } from "../src/http-problems.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { contextHeaders } from "./callers.ts";
import { effectTest, settle } from "./effect-test.ts";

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
