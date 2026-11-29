// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  agentSettingsSpecSchema,
  type AgentSettingsSnapshot,
} from "@pe/agent-contracts/agent-settings";
import { Schema } from "effect";
import generated from "../../../host/src/engine/agent-settings.generated.json";
import { AgentSettingsForm } from "./settings-fields";
import { ProviderSettings } from "./provider-settings";
import { resetAgentSettingsStoreForTests, useAgentSettings } from "./agent-settings";
import { peClient } from "#/host/pe-client";
import { peReadings } from "#/host/resource-stream";
import {
  ProviderAccountSection,
  ProviderEnvironmentSection,
  ProviderSetupSection,
} from "./provider-parts";

afterEach(() => {
  cleanup();
  resetAgentSettingsStoreForTests();
  vi.restoreAllMocks();
});

test.each([
  [[], "Client credential requirements are unknown."],
  [[{}], "Client credential requirements are unknown."],
  [[{ requiresClientAuth: true }], "The gateway lists models that require client credentials."],
  [
    [{ requiresClientAuth: false }],
    "The gateway lists models that accept requests without client credentials.",
  ],
  [
    [{ requiresClientAuth: true }, { requiresClientAuth: false }],
    "Client credential requirements vary by model.",
  ],
] as const)("explains the Claude firm gateway model list %j", (models, detail) => {
  const gateway = "https://gateway.test";
  const gatewayModels = {
    gateway,
    models: models.map((row, index) => ({ ...row, id: String(index) })),
  };
  const snapshot: AgentSettingsSnapshot = {
    spec: Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated),
    values: {},
    instances: [],
    gatewayModels,
    providers: [
      {
        id: "pea-claude",
        driver: "claudeAgent",
        label: "Claude",
        displayName: "Pea Claude",
        mark: "claude",
        enabled: true,
        signedIn: false,
        canInstall: false,
        canUpdate: false,
        canSignIn: true,
        canSignOut: false,
        environment: [],
        values: {},
        inference: { gateway, credential: "gateway-key", pending: false },
      },
    ],
  };
  const view = render(
    <ProviderSettings
      snapshot={snapshot}
      apply={async () => {}}
      disabled={false}
      initialProviderId="pea-claude"
    />,
  );
  expect(view.getByText(`Gateway key (gateway.test). ${detail}`)).toBeTruthy();
  view.rerender(
    <ProviderSettings
      snapshot={{
        ...snapshot,
        gatewayModels: { ...gatewayModels, gateway: "https://next.test" },
      }}
      apply={async () => {}}
      disabled={false}
      initialProviderId="pea-claude"
    />,
  );
  expect(
    view.getByText("Gateway key (gateway.test). Client credential requirements are unknown."),
  ).toBeTruthy();
});

test("renders the checked-in settings projection and submits a checkbox edit from it", async () => {
  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  const apply = vi.fn(async () => {});
  const view = render(
    <AgentSettingsForm snapshot={{ spec, values: {}, instances: [] }} apply={apply} />,
  );
  const checkbox = view.getByRole("checkbox", { name: /^continue threads after server update$/i });
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  expect(view.getByRole("button", { name: /^response streaming mode$/i }).textContent).toContain(
    "Paragraph",
  );
  expect(view.getByRole("textbox", { name: /^thread title instructions$/i })).toBeTruthy();
  const days = view.getByRole("spinbutton", { name: "Sidebar Auto Settle After Days" });
  expect(days.getAttribute("min")).toBe("1");
  expect(days.getAttribute("max")).toBe("90");
  expect(days).toHaveProperty("value", "7");
  expect(view.getByRole("checkbox", { name: "Sidebar Auto Settle On Merge" })).toHaveProperty(
    "checked",
    true,
  );
  expect(view.queryByText("Binary path")).toBeNull();
  fireEvent.click(checkbox);
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      path: ["continueThreadsAfterServerUpdate"],
      value: false,
    }),
  );
  fireEvent.change(days, { target: { value: "" } });
  fireEvent.click(view.getByRole("button", { name: "Save Sidebar Auto Settle After Days" }));
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      path: ["sidebarAutoSettleAfterDays"],
      value: null,
    }),
  );
});

test("compact picker hides raw driver fields at first glance and opens engine detail in place", async () => {
  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  const apply = vi.fn(async () => {});
  const view = render(
    <ProviderSettings
      snapshot={{
        spec,
        values: {},
        instances: [],
        providers: [
          {
            id: "office",
            driver: "antigravity",
            label: "Antigravity",
            displayName: "Office",
            status: "Sign-in required",
            enabled: true,
            installed: true,
            canInstall: true,
            canUpdate: false,
            canSignIn: true,
            canSignOut: false,
            environment: [{ name: "API_TOKEN", secret: true }],
            values: {
              authMethod: "gemini-api-key",
              apiKey: true,
            },
          },
        ],
      }}
      apply={apply}
      disabled={false}
    />,
  );
  // First glance shows compact picker row, never raw driver fields.
  expect(view.getByText("Office")).toBeTruthy();
  expect(view.getByText("Own environment")).toBeTruthy();
  expect(view.queryByLabelText("API key")).toBeNull();
  expect(view.queryByText("Binary path")).toBeNull();

  // Toggling the row switch calls enable-provider without opening detail.
  fireEvent.click(view.getByRole("switch", { name: "Enable Office" }));
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "enable-provider",
      instanceId: "office",
      enabled: false,
    }),
  );
  expect(view.queryByLabelText("API key")).toBeNull();

  // Clicking the row opens engine detail in place with all driver fields and environment controls.
  fireEvent.click(view.getByText("Office"));
  expect(view.getByRole("button", { name: "Sign-in method" }).textContent).toContain(
    "Gemini API key",
  );
  const secret = view.getByLabelText("API key");
  if (!(secret instanceof HTMLInputElement)) throw new Error("Expected a password input");
  expect(secret.type).toBe("password");
  expect(secret.value).toBe("");
  expect(secret.placeholder).toBe("Configured");
  expect(view.getByLabelText("Value for API_TOKEN")).toHaveProperty("value", "");
  expect(view.queryByText("GCP project")).toBeNull();
  expect(view.queryByText("Custom Models")).toBeNull();

  // Back returns to the compact picker.
  fireEvent.click(view.getByRole("button", { name: "All providers" }));
  expect(view.queryByLabelText("API key")).toBeNull();
  expect(view.getByText("Own environment")).toBeTruthy();
});

test("reusable setup, account, and environment parts work standalone for another surface", async () => {
  const save = vi.fn(async () => true);
  const provider = {
    id: "codex",
    driver: "codex",
    label: "Codex",
    displayName: "Codex",
    mark: "codex" as const,
    enabled: true,
    installed: false,
    status: "Runtime unavailable",
    canInstall: true,
    canUpdate: false,
    canSignIn: true,
    canSignOut: false,
    values: {},
    environment: [],
  };
  const view = render(
    <div>
      <ProviderSetupSection provider={provider} save={save} locked={false} />
      <ProviderAccountSection provider={provider} save={save} locked={false} />
      <ProviderEnvironmentSection provider={provider} save={save} locked={false} />
    </div>,
  );
  fireEvent.click(view.getByRole("button", { name: "Install runtime" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ kind: "install", instanceId: "codex" }));
  fireEvent.click(view.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ kind: "sign-in", instanceId: "codex" }));
  expect(view.getByLabelText("Variable name")).toBeTruthy();
});

test("concurrent saves refresh the shared snapshot once both settle instead of letting an older response win (Item 6)", async () => {
  vi.spyOn(peReadings, "subscribe").mockImplementation(() => () => {});
  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  const makeSnap = (gw: string): AgentSettingsSnapshot => ({
    spec,
    values: { inferenceGateway: gw },
    instances: [],
    providers: [],
  });

  let resolveFirst!: (snap: AgentSettingsSnapshot) => void;
  let resolveSecond!: (snap: AgentSettingsSnapshot) => void;
  let getCount = 0;
  let actCount = 0;

  vi.spyOn(peClient, "call").mockImplementation((async (id: string) => {
    if (id === "agent-settings.get") {
      getCount += 1;
      return makeSnap(getCount === 1 ? "https://initial.test" : "https://authoritative.test");
    }
    if (id === "agent-settings.act") {
      actCount += 1;
      if (actCount === 1) {
        return await new Promise<AgentSettingsSnapshot>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return await new Promise<AgentSettingsSnapshot>((resolve) => {
        resolveSecond = resolve;
      });
    }
    throw new Error(`unexpected ${id}`);
  }) as typeof peClient.call);

  let api!: ReturnType<typeof useAgentSettings>;
  function Harness() {
    api = useAgentSettings(true);
    return <div data-gw={String(api.snapshot?.values.inferenceGateway ?? "")} />;
  }

  const view = render(<Harness />);
  await waitFor(() => expect(api.snapshot?.values.inferenceGateway).toBe("https://initial.test"));

  // Start two overlapping saves where the second resolves first and the stale first resolves last.
  const first = api.apply({
    kind: "field",
    path: ["inferenceGateway"],
    value: "https://first.test",
  });
  const second = api.apply({
    kind: "field",
    path: ["inferenceGateway"],
    value: "https://second.test",
  });

  resolveSecond(makeSnap("https://second.test"));
  await second;
  resolveFirst(makeSnap("https://first.test"));
  await first;

  // Store must re-read authoritative host snapshot instead of keeping stale first.test.
  await waitFor(() =>
    expect(view.container.querySelector("[data-gw]")?.getAttribute("data-gw")).toBe(
      "https://authoritative.test",
    ),
  );
  expect(getCount).toBeGreaterThanOrEqual(2);
});

test("marks agent settings stale on stream failure/gap and re-reads on reconnect (Item 9)", async () => {
  type FrameListener = Parameters<typeof peReadings.subscribe>[1];
  let modelsListener: FrameListener | undefined;
  let resyncListener: (() => void) | undefined;

  vi.spyOn(peReadings, "subscribe").mockImplementation((_req, listener) => {
    modelsListener = listener;
    return () => {
      modelsListener = undefined;
    };
  });
  vi.spyOn(peReadings, "onResync").mockImplementation((listener) => {
    resyncListener = listener;
    return () => {
      resyncListener = undefined;
    };
  });

  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  let getCount = 0;
  vi.spyOn(peClient, "call").mockImplementation((async (id: string) => {
    if (id === "agent-settings.get") {
      getCount += 1;
      return {
        spec,
        values: { inferenceGateway: getCount === 1 ? "https://before.test" : "https://after.test" },
        instances: [],
        providers: [],
      } satisfies AgentSettingsSnapshot;
    }
    throw new Error(`unexpected ${id}`);
  }) as typeof peClient.call);

  let latest: ReturnType<typeof useAgentSettings> | undefined;
  function Harness() {
    latest = useAgentSettings(true);
    return (
      <div
        data-stale={String(Boolean((latest as { stale?: boolean }).stale))}
        data-gw={String(latest.snapshot?.values.inferenceGateway ?? "")}
      />
    );
  }

  const view = render(<Harness />);
  await waitFor(() =>
    expect(latest?.snapshot?.values.inferenceGateway).toBe("https://before.test"),
  );
  expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");

  // Stream failure marks snapshot stale without waiting for focus change.
  modelsListener?.({ kind: "failure", key: "agent-models", error: "stream lost" });
  await waitFor(() =>
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("true"),
  );

  // Reconnect triggers immediate re-read and clears stale.
  resyncListener?.();
  await waitFor(() => {
    expect(view.container.querySelector("[data-gw]")?.getAttribute("data-gw")).toBe(
      "https://after.test",
    );
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");
  });

  // Stream gap also marks stale, and the next fresh snapshot re-reads and clears stale.
  modelsListener?.({ kind: "gap", key: "agent-models", dropped: 1 });
  await waitFor(() =>
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("true"),
  );
  modelsListener?.({ kind: "snapshot", key: "agent-models", value: { models: [] } });
  await waitFor(() => {
    expect(getCount).toBeGreaterThanOrEqual(3);
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");
  });
});
