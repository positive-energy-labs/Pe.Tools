import { expect, test, vi } from "vite-plus/test";
import { makeAgentSettingsDoor, type T3SettingsClient } from "../src/engine/agent-settings.ts";

test("projects only agent settings and round-trips a field update", async () => {
  let settings = {
    responseStreamingMode: "paragraph",
    defaultTheme: "private UI setting",
    providerInstances: {},
  };
  const client = {
    getSettings: async () => settings,
    updateSettings: vi.fn<T3SettingsClient["updateSettings"]>(async ({ patch }) => {
      settings = { ...settings, ...patch };
      return settings;
    }),
  } satisfies T3SettingsClient;
  const door = makeAgentSettingsDoor(client);

  expect((await door.read()).values).toEqual({ responseStreamingMode: "paragraph" });
  const changed = await door.act({ kind: "field", path: ["responseStreamingMode"], value: "turn" });
  expect(client.updateSettings).toHaveBeenCalledWith({ patch: { responseStreamingMode: "turn" } });
  expect(changed.values).toEqual({ responseStreamingMode: "turn" });
  expect(await door.read()).toEqual(changed);
  expect(JSON.stringify(changed)).not.toContain("private UI setting");

  await expect(
    door.act({ kind: "field", path: ["defaultTheme"], value: "other" }),
  ).rejects.toMatchObject({ status: 400 });
  expect(client.updateSettings).toHaveBeenCalledTimes(1);
});

test("redacts secrets and preserves sibling fields when replacing a provider instance", async () => {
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
    getSettings: async () => wire(),
    updateSettings: vi.fn<T3SettingsClient["updateSettings"]>(
      async ({ providerInstanceMutation }) => {
        expect(providerInstanceMutation).toEqual({
          operation: "upsert",
          instanceId: "office",
          instance: { ...current, config: { ...current.config, gcpProject: "office-project" } },
        });
        Object.assign(current.config, { gcpProject: "office-project" });
        return wire();
      },
    ),
  } satisfies T3SettingsClient;
  const door = makeAgentSettingsDoor(client);
  const before = await door.read();
  expect(before.instances).toEqual([
    {
      id: "office",
      driver: "antigravity",
      label: "Office",
      values: { authMethod: "gemini-api-key", apiKey: true },
    },
  ]);
  expect(JSON.stringify(before)).not.toContain("redacted fixture marker");
  const changed = await door.act({
    kind: "field",
    instanceId: "office",
    path: ["gcpProject"],
    value: "office-project",
  });
  expect(changed.instances[0]?.values.gcpProject).toBe("office-project");
  expect(client.updateSettings).toHaveBeenCalledTimes(1);
});
