// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  agentSettingsSpecSchema,
  type AgentSettingsSnapshot,
} from "@pe/agent-contracts/agent-settings";
import { LaneId, type Lane } from "@pe/agent-contracts/pea-session";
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

test("Settings offers managed engines without an Add instance control", () => {
  const view = render(
    <ProviderSettings
      snapshot={{
        spec: Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated),
        values: {},
        instances: [],
        providers: [
          {
            id: LaneId.make("codex"),
            mark: "codex",
            driver: "codex",
            label: "Codex",
            displayName: "Codex",
            enabled: true,
            values: {},
            environment: [],
            canInstall: false,
            canSignIn: true,
            canSignOut: false,
            canUpdate: false,
          },
        ],
      }}
      disabled={false}
      apply={async () => {}}
    />,
  );
  expect(view.getByRole("switch", { name: "Enable Codex" })).toBeTruthy();
  expect(view.queryByRole("button", { name: /add.*instance/i })).toBeNull();
  fireEvent.click(view.getByText("Codex"));
  expect(view.getByRole("button", { name: "All providers" })).toBeTruthy();
});

test("Settings opens the chosen lane and saves it as the new chat default", async () => {
  const subscription: Lane = {
    id: LaneId.make("codex-subscription"),
    engine: "codex",
    pays: "subscription",
    via: { kind: "direct" },
    label: "Codex subscription",
    state: { is: "ready", models: [{ model: "shared-model", label: "Shared model" }] },
  };
  const firm: Lane = {
    ...subscription,
    id: LaneId.make("codex-firm"),
    pays: "firm-key",
    label: "Codex firm key",
  };
  const choice = { lane: firm.id, model: "shared-model" };
  const call = vi.spyOn(peClient, "call").mockResolvedValue({ ok: true, value: choice });
  const view = render(
    <ProviderSettings
      snapshot={{
        spec: Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated),
        values: {},
        instances: [],
        providers: [subscription, firm].map((lane) => ({
          id: lane.id,
          mark: lane.engine,
          driver: lane.engine,
          label: lane.label,
          displayName: lane.label,
          enabled: true,
          values: {},
          environment: [],
          canInstall: false,
          canSignIn: false,
          canSignOut: false,
          canUpdate: false,
        })),
      }}
      lanes={[subscription, firm]}
      defaultChoice={{ ...choice, lane: subscription.id }}
      disabled={false}
      apply={async () => {}}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: /^Codex firm key/ }));
  fireEvent.click(view.getByRole("button", { name: "Use as default for new chats" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("agent-session.set-model", { body: choice }),
  );
});

test("reusable setup, account, and environment parts work standalone for another surface", async () => {
  const save = vi.fn(async () => true);
  const provider = {
    id: LaneId.make("codex"),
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
  modelsListener?.({ kind: "failure", key: "agent-lanes", error: "stream lost" });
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
  modelsListener?.({ kind: "gap", key: "agent-lanes", dropped: 1 });
  await waitFor(() =>
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("true"),
  );
  modelsListener?.({ kind: "snapshot", key: "agent-lanes", value: { lanes: [] } });
  await waitFor(() => {
    expect(getCount).toBeGreaterThanOrEqual(3);
    expect(view.container.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");
  });
});

test("Settings renders the lane refusal and its fixing action", async () => {
  const lane: Lane = {
    id: LaneId.make("fixture-claude"),
    engine: "claude",
    label: "Claude · Gateway key",
    pays: "gateway-key",
    via: { kind: "gateway", name: "gateway.test" },
    state: { is: "needs", what: "The gateway did not answer.", act: "check-again" },
  };
  const apply = vi.fn(async () => {});
  const view = render(
    <ProviderSettings
      snapshot={{
        spec: Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated),
        values: {},
        instances: [],
        providers: [
          {
            id: lane.id,
            label: "Claude",
            displayName: "Claude",
            driver: "claudeAgent",
            mark: "claude",
            enabled: true,
            installed: true,
            values: {},
            environment: [],
            canInstall: false,
            canUpdate: false,
            canSignIn: false,
            canSignOut: false,
            inference: {
              credential: "gateway-key",
              gateway: "https://gateway.test",
            },
          },
        ],
      }}
      initialProviderId={lane.id}
      disabled={false}
      lanes={[lane]}
      apply={apply}
    />,
  );
  expect(view.getByText("The gateway did not answer.")).toBeTruthy();
  expect(view.getByText("check needed")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Check again" }));
  await waitFor(() =>
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      kind: "check-again",
      instanceId: lane.id,
    }),
  );
});
