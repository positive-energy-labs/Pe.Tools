// @vitest-environment jsdom
import { EngineSentence } from "@pe/agent-contracts/pea-session";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { Schema } from "effect";
import {
  agentSettingsSpecSchema,
  type AgentSettingsAct,
  type AgentSettingsSnapshot,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import generated from "../../../host/src/engine/agent-settings.generated.json";
import { PeaSetupFrame } from "./pea-setup";
import { LaneId, type Lane } from "@pe/agent-contracts/pea-session";
import { runSetupSteps, type SetupStepStatus } from "./setup-runner";

afterEach(cleanup);

const baseSpec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
const instantSleep = async () => {};
const readyLane: Lane = {
  id: LaneId.make("codex"),
  engine: "codex",
  label: "Codex",
  pays: "gateway-key",
  via: { kind: "gateway", name: "gateway.test" },
  state: { is: "ready", models: [{ model: "gpt-5.4", label: "GPT-5.4" }] },
};
const needsGateway = (what: string, act: "fix-gateway" | "check-again" = "fix-gateway"): Lane => ({
  ...readyLane,
  state: { is: "needs", what: EngineSentence.make(what), act },
});

function makeProvider(overrides: Partial<ProviderReading> = {}): ProviderReading {
  return {
    id: readyLane.id,
    driver: "codex",
    label: "Codex",
    displayName: "Codex",
    mark: "codex",
    enabled: true,
    installed: false,
    status: "Runtime unavailable",
    signedIn: false,
    canInstall: true,
    canUpdate: false,
    canSignIn: true,
    canSignOut: false,
    values: {},
    environment: [],
    inference: {
      credential: "subscription",
      gateway: "",
    },
    ...overrides,
  };
}

function makeSnapshot(
  providers: readonly ProviderReading[],
  overrides: Partial<AgentSettingsSnapshot> = {},
): AgentSettingsSnapshot {
  return {
    spec: baseSpec,
    values: {},
    instances: [],
    providers: [...providers],
    ...overrides,
  };
}

describe("runSetupSteps", () => {
  test("firm gateway path runs route, install, tools, check in order and succeeds", async () => {
    const calls: AgentSettingsAct[] = [];
    let models: Lane[] = [];
    let state = makeSnapshot([makeProvider()]);
    let readCount = 0;

    const act = async (action: AgentSettingsAct) => {
      calls.push(action);
      if (action.kind === "field" && action.path[0] === "inferenceGateway") {
        state = makeSnapshot(
          [
            makeProvider({
              inference: {
                credential: "gateway-key",
                gateway: String(action.value),
              },
            }),
          ],
          {
            values: { inferenceGateway: action.value },
            gatewayProbe: { gateway: String(action.value), hasModels: true },
          },
        );
      } else if (action.kind === "install") {
        state = makeSnapshot(
          [
            makeProvider({
              installed: false,
              installation: {
                phase: "downloading",
                operationId: "op-1",
                downloadedBytes: 50,
                totalBytes: 100,
                version: null,
                installedVersion: null,
                canRemove: false,
                message: "Downloading Codex.",
              },
              inference: {
                credential: "gateway-key",
                gateway: "https://aperture.firm.ts.net",
              },
            }),
          ],
          {
            values: { inferenceGateway: "https://aperture.firm.ts.net" },
            gatewayProbe: { gateway: "https://aperture.firm.ts.net", hasModels: true },
          },
        );
      } else if (action.kind === "refresh-provider") {
        models = [readyLane];
      }
      return state;
    };

    const read = async () => {
      readCount += 1;
      // After one downloading poll, install finishes.
      if (state.providers?.[0]?.installation?.phase === "downloading" && readCount >= 2) {
        state = makeSnapshot(
          [
            makeProvider({
              installed: true,
              version: "0.165.0",
              status: "Ready",
              installation: {
                phase: "succeeded",
                operationId: "op-1",
                downloadedBytes: 100,
                totalBytes: 100,
                version: "0.165.0",
                installedVersion: "0.165.0",
                canRemove: false,
                message: "Codex installed.",
              },
              inference: {
                credential: "gateway-key",
                gateway: "https://aperture.firm.ts.net",
              },
            }),
          ],
          {
            values: { inferenceGateway: "https://aperture.firm.ts.net" },
            gatewayProbe: { gateway: "https://aperture.firm.ts.net", hasModels: true },
          },
        );
      }
      return state;
    };

    let latestSteps: readonly SetupStepStatus[] = [];
    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://aperture.firm.ts.net",
        apiKey: "",
      },
      {
        act,
        read,
        readLanes: () => models,
        onSteps: (steps) => {
          latestSteps = steps;
        },
        signal: new AbortController().signal,
        sleep: instantSleep,
      },
    );

    expect(outcome).toEqual({ ok: true });
    expect(calls.map((c) => c.kind)).toEqual(["field", "install", "refresh-provider"]);
    expect(latestSteps.map((s) => [s.id, s.state])).toEqual([
      ["route", "receipt"],
      ["install", "receipt"],
      ["tools", "receipt"],
      ["check", "receipt"],
    ]);
  });

  test("skips already-satisfied steps and stops at the first failure with exact host reason", async () => {
    const calls: AgentSettingsAct[] = [];
    const gateway = "https://aperture.firm.ts.net";
    const initial = makeSnapshot(
      [
        makeProvider({
          installed: true,
          version: "0.165.0",
          status: "Ready",
          inference: {
            credential: "gateway-key",
            gateway,
          },
        }),
      ],
      {
        values: { inferenceGateway: gateway },
        gatewayProbe: { gateway, hasModels: true },
      },
    );

    let latestSteps: readonly SetupStepStatus[] = [];
    const outcome = await runSetupSteps(
      initial,
      { path: "gateway", engine: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act: async (action) => {
          calls.push(action);
          return initial;
        },
        read: async () => initial,
        readLanes: () => [needsGateway("The gateway has locked the model.")],
        onSteps: (steps) => {
          latestSteps = steps;
        },
        signal: new AbortController().signal,
        sleep: instantSleep,
      },
    );

    // Route and install were already satisfied so only check ran.
    expect(calls.map((c) => c.kind)).toEqual(["refresh-provider"]);
    expect(outcome).toEqual({
      ok: false,
      failedStep: "check",
      reason: "The gateway has locked the model.",
    });
    expect(latestSteps.map((s) => [s.id, s.state, s.fact])).toEqual([
      ["route", "receipt", "aperture.firm.ts.net"],
      ["install", "receipt", "v0.165.0"],
      ["tools", "receipt", "configured"],
      ["check", "error", "The gateway has locked the model."],
    ]);
  });

  test("stops at failed install and retries only from the failed step", async () => {
    const calls: AgentSettingsAct[] = [];
    const gateway = "https://aperture.firm.ts.net";
    const gatewayProbe = { gateway, hasModels: true };
    let failOnce = true;
    let state = makeSnapshot(
      [
        makeProvider({
          installed: false,
          inference: { credential: "gateway-key", gateway },
        }),
      ],
      { values: { inferenceGateway: gateway }, gatewayProbe },
    );
    let models: Lane[] = [];

    const act = async (action: AgentSettingsAct) => {
      calls.push(action);
      if (action.kind === "install") {
        if (failOnce) {
          failOnce = false;
          state = makeSnapshot(
            [
              makeProvider({
                installed: false,
                installation: {
                  phase: "failed",
                  operationId: "op-fail",
                  downloadedBytes: 0,
                  totalBytes: null,
                  version: null,
                  installedVersion: null,
                  canRemove: false,
                  message: "Checksum mismatch.",
                },
                inference: { credential: "gateway-key", gateway },
              }),
            ],
            { values: { inferenceGateway: gateway }, gatewayProbe },
          );
        } else {
          state = makeSnapshot(
            [
              makeProvider({
                installed: true,
                version: "0.165.0",
                status: "Ready",
                inference: { credential: "gateway-key", gateway },
              }),
            ],
            { values: { inferenceGateway: gateway }, gatewayProbe },
          );
          models = [readyLane];
        }
      }
      return state;
    };

    const first = await runSetupSteps(
      state,
      { path: "gateway", engine: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act,
        read: async () => state,
        readLanes: () => models,
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
      },
    );
    expect(first).toEqual({
      ok: false,
      failedStep: "install",
      reason: "Checksum mismatch.",
    });
    expect(calls.map((c) => c.kind)).toEqual(["install"]);

    // Retry skips route (still satisfied) and succeeds from install onward.
    calls.length = 0;
    const second = await runSetupSteps(
      state,
      { path: "gateway", engine: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act,
        read: async () => state,
        readLanes: () => models,
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
      },
    );
    expect(second).toEqual({ ok: true });
    expect(calls.map((c) => c.kind)).toEqual(["install", "refresh-provider"]);
  });

  test("personal-key path saves OPENAI_API_KEY and verifies offered model", async () => {
    const calls: AgentSettingsAct[] = [];
    let state = makeSnapshot([
      makeProvider({
        installed: true,
        status: "Sign-in required",
        inference: { credential: "subscription", gateway: "" },
      }),
    ]);
    let models: Lane[] = [];

    const act = async (action: AgentSettingsAct) => {
      calls.push(action);
      if (action.kind === "set-environment") {
        state = makeSnapshot([
          makeProvider({
            installed: true,
            status: "Ready",
            inference: { credential: "personal-key", gateway: "" },
            environment: [{ name: "OPENAI_API_KEY", secret: true }],
          }),
        ]);
        models = [readyLane];
      }
      return state;
    };

    const outcome = await runSetupSteps(
      state,
      { path: "personal-key", engine: "codex", gatewayUrl: "", apiKey: "sk-test-value" },
      {
        act,
        read: async () => state,
        readLanes: () => models,
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
      },
    );
    expect(outcome).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        kind: "set-environment",
        instanceId: "codex",
        name: "OPENAI_API_KEY",
        value: "sk-test-value",
        secret: true,
      },
      { kind: "refresh-provider", instanceId: "codex" },
    ]);
  });
});

describe("PeaSetupFrame", () => {
  test("defaults to subscription path when no gateway is set and lets user enter a gateway URL", async () => {
    const snapshot = makeSnapshot([
      makeProvider({ id: readyLane.id, displayName: "Codex" }),
      makeProvider({
        id: LaneId.make("pea-claude"),
        driver: "claudeAgent",
        displayName: "Claude",
        mark: "claude",
      }),
    ]);
    const apply = vi.fn(async () => snapshot);
    const view = render(
      <PeaSetupFrame
        snapshot={snapshot}
        lanes={[]}
        disabled={false}
        apply={apply}
        refresh={async () => snapshot}
      />,
    );

    expect(view.getByRole("button", { name: "Set up Codex" })).toBeTruthy();
    expect(view.getByText("sign in")).toBeTruthy();

    // Switch path to Firm gateway in place without leaving the frame.
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("Firm gateway"));

    const connect = view.getByRole("button", { name: "Connect" });
    expect(connect.getAttribute("aria-disabled")).toBe("true");
    const urlInput = view.getByLabelText("Gateway URL");
    fireEvent.change(urlInput, { target: { value: "https://bad.invalid" } });
    await waitFor(() => expect(connect.getAttribute("aria-disabled")).toBeNull());
  });

  test("refuses direct, non-https, and half-typed gateway addresses in the frame", async () => {
    const snapshot = makeSnapshot([makeProvider({ id: readyLane.id, displayName: "Codex" })]);
    const view = render(
      <PeaSetupFrame
        snapshot={snapshot}
        lanes={[]}
        disabled={false}
        apply={async () => snapshot}
        refresh={async () => snapshot}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("Firm gateway"));

    const connect = view.getByRole("button", { name: "Connect" });
    const urlInput = view.getByLabelText("Gateway URL");

    for (const bad of [
      "direct",
      "http://aperture.firm.ts.net",
      "https://ap",
      "https://aperture.",
      "https://user:pass@aperture.firm.ts.net",
      "https://aperture.firm.ts.net?foo=1",
    ]) {
      fireEvent.change(urlInput, { target: { value: bad } });
      expect(connect.getAttribute("aria-disabled")).toBe("true");
    }

    fireEvent.change(urlInput, { target: { value: "https://APERTURE.FIRM.TS.NET:443/" } });
    await waitFor(() => expect(connect.getAttribute("aria-disabled")).toBeNull());
  });
});

describe("gateway route safety (Item 1)", () => {
  test("compares canonical gateway URLs (lowercase host, default port stripped) and requires gatewayProbe rows", async () => {
    const canonical = "https://aperture.firm.ts.net";
    const calls: AgentSettingsAct[] = [];
    let state = makeSnapshot([
      makeProvider({
        installed: true,
        status: "Ready",
        inference: { credential: "subscription", gateway: "" },
      }),
    ]);
    const models: Lane[] = [readyLane];

    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://APERTURE.FIRM.TS.NET:443/",
        apiKey: "",
      },
      {
        act: async (action) => {
          calls.push(action);
          if (action.kind === "field" && action.path[0] === "inferenceGateway") {
            state = makeSnapshot(
              [
                makeProvider({
                  installed: true,
                  status: "Ready",
                  inference: { credential: "gateway-key", gateway: canonical },
                }),
              ],
              {
                values: { inferenceGateway: canonical },
                gatewayProbe: { gateway: canonical, hasModels: true },
              },
            );
          }
          return state;
        },
        read: async () => state,
        readLanes: () => models,
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 50,
        checkTimeoutMs: 50,
      },
    );

    expect(outcome).toEqual({ ok: true });
    expect(calls[0]).toEqual({
      kind: "field",
      path: ["inferenceGateway"],
      value: canonical,
    });
  });

  test("fails at set route when gatewayProbe has no rows and restores previous override only if unchanged", async () => {
    const calls: AgentSettingsAct[] = [];
    const previous = "https://previous.firm.ts.net";
    let state = makeSnapshot([makeProvider({ installed: true, status: "Ready" })], {
      values: { inferenceGateway: previous },
    });

    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://unreachable.invalid",
        apiKey: "",
      },
      {
        act: async (action) => {
          calls.push(action);
          if (action.kind === "field" && action.path[0] === "inferenceGateway") {
            state = makeSnapshot(
              [
                makeProvider({
                  installed: true,
                  status: "Ready",
                  inference: {
                    credential: "gateway-key",
                    gateway: String(action.value),
                  },
                }),
              ],
              { values: { inferenceGateway: action.value } },
            );
          }
          return state;
        },
        read: async () => state,
        readLanes: () => [],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 0,
        checkTimeoutMs: 0,
      },
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok && "failedStep" in outcome) {
      expect(outcome.failedStep).toBe("route");
    } else {
      throw new Error("expected route failure");
    }
    expect(calls).toEqual([
      { kind: "field", path: ["inferenceGateway"], value: "https://unreachable.invalid" },
      { kind: "field", path: ["inferenceGateway"], value: previous },
    ]);

    // If another window changed the override before rollback, do not clobber it.
    calls.length = 0;
    const otherWindow = "https://other-window.firm.ts.net";
    let raced = makeSnapshot([makeProvider({ installed: true, status: "Ready" })], {
      values: { inferenceGateway: previous },
    });
    let wroteOnce = false;
    const racedOutcome = await runSetupSteps(
      raced,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://unreachable.invalid",
        apiKey: "",
      },
      {
        act: async (action) => {
          calls.push(action);
          if (action.kind === "field") {
            wroteOnce = true;
            raced = makeSnapshot(
              [
                makeProvider({
                  installed: true,
                  status: "Ready",
                  inference: {
                    credential: "gateway-key",
                    gateway: String(action.value),
                  },
                }),
              ],
              { values: { inferenceGateway: otherWindow } },
            );
          }
          return raced;
        },
        read: async () => {
          if (!wroteOnce) return raced;
          return raced;
        },
        readLanes: () => [],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 0,
        checkTimeoutMs: 0,
      },
    );
    expect(racedOutcome.ok).toBe(false);
    expect(calls).toEqual([
      { kind: "field", path: ["inferenceGateway"], value: "https://unreachable.invalid" },
    ]);
  });

  test("restores previous override on cancel during route verification", async () => {
    const calls: AgentSettingsAct[] = [];
    const controller = new AbortController();
    let state = makeSnapshot([makeProvider({ installed: true, status: "Ready" })], {
      values: { inferenceGateway: "" },
    });

    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://slow.invalid",
        apiKey: "",
      },
      {
        act: async (action) => {
          calls.push(action);
          if (action.kind === "field" && action.path[0] === "inferenceGateway") {
            state = makeSnapshot(
              [
                makeProvider({
                  installed: true,
                  status: "Ready",
                  inference: {
                    credential: "gateway-key",
                    gateway: String(action.value),
                  },
                }),
              ],
              { values: { inferenceGateway: action.value } },
            );
          }
          return state;
        },
        read: async () => {
          if (calls.length === 1 && !controller.signal.aborted) {
            controller.abort();
          }
          return state;
        },
        readLanes: () => [],
        onSteps: () => {},
        signal: controller.signal,
        sleep: instantSleep,
        routeTimeoutMs: 5000,
      },
    );

    expect(outcome).toEqual({ ok: false, cancelled: true });
    expect(calls).toEqual([
      { kind: "field", path: ["inferenceGateway"], value: "https://slow.invalid" },
      { kind: "field", path: ["inferenceGateway"], value: "" },
    ]);
  });

  test("refuses to write when override changed since the frame last drew it", async () => {
    const calls: AgentSettingsAct[] = [];
    const drawn = makeSnapshot([makeProvider({ installed: true, status: "Ready" })], {
      values: { inferenceGateway: "" },
    });
    const newer = makeSnapshot([makeProvider({ installed: true, status: "Ready" })], {
      values: { inferenceGateway: "https://newer.firm.ts.net" },
    });

    const outcome = await runSetupSteps(
      drawn,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://stale.firm.ts.net",
        apiKey: "",
      },
      {
        act: async (action) => {
          calls.push(action);
          return newer;
        },
        read: async () => newer,
        readLanes: () => [],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 0,
        checkTimeoutMs: 0,
      },
    );

    expect(calls).toEqual([]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok && "failedStep" in outcome) {
      expect(outcome.failedStep).toBe("route");
      expect(outcome.reason.toLowerCase()).toContain("changed");
    } else {
      throw new Error("expected stale-tab refusal");
    }
  });
});

describe("typed API key safety (Item 2)", () => {
  test("clears typed key on engine switch, path switch, and failed write without echoing key", async () => {
    const synthetic = "synthetic-test-secret-001";
    const snapshot = makeSnapshot([
      makeProvider({
        id: readyLane.id,
        displayName: "Codex",
        installed: true,
        status: "Sign-in required",
      }),
      makeProvider({
        id: LaneId.make("pea-claude"),
        driver: "claudeAgent",
        displayName: "Claude",
        mark: "claude",
        installed: true,
        status: "Sign-in required",
      }),
    ]);
    const apply = vi.fn(async () => {
      throw new Error(`Rejected ${synthetic}`);
    });
    const view = render(
      <PeaSetupFrame
        snapshot={snapshot}
        lanes={[]}
        disabled={false}
        apply={apply}
        refresh={async () => snapshot}
      />,
    );

    // Switch to My key
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("My key"));

    const codexInput = view.getByLabelText("Codex API key") as HTMLInputElement;
    fireEvent.change(codexInput, { target: { value: synthetic } });
    expect(codexInput.value).toBe(synthetic);

    // Switching engine clears the key so it cannot be saved under Claude.
    fireEvent.click(view.getByRole("button", { name: "Claude" }));
    const claudeInput = view.getByLabelText("Claude API key") as HTMLInputElement;
    expect(claudeInput.value).toBe("");

    // Switching path clears the key too.
    fireEvent.change(claudeInput, { target: { value: synthetic } });
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("My subscription"));
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("My key"));
    expect((view.getByLabelText("Claude API key") as HTMLInputElement).value).toBe("");

    // Failed write settles -> input is cleared and error message never contains the secret.
    fireEvent.change(view.getByLabelText("Claude API key"), { target: { value: synthetic } });
    fireEvent.click(view.getByRole("button", { name: "Set up Claude" }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((view.getByLabelText("Claude API key") as HTMLInputElement).value).toBe(""),
    );
    expect(view.container.textContent).not.toContain(synthetic);
  });

  test("requires explicit Replace key before overwriting a saved key", async () => {
    const snapshot = makeSnapshot([
      makeProvider({
        installed: true,
        status: "Ready",
        environment: [{ name: "OPENAI_API_KEY", secret: true }],
        inference: { credential: "personal-key", gateway: "" },
      }),
    ]);
    const view = render(
      <PeaSetupFrame
        snapshot={snapshot}
        lanes={[]}
        disabled={false}
        apply={async () => snapshot}
        refresh={async () => snapshot}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("My key"));

    // No raw password field until user explicitly asks to replace.
    expect(view.queryByLabelText("Codex API key")).toBeNull();
    const replaceBtn = view.getByRole("button", { name: "Replace key" });
    fireEvent.click(replaceBtn);
    expect(view.getByLabelText("Codex API key")).toBeTruthy();

    // Runner also refuses silent overwrite when allowReplaceKey is not set.
    const calls: AgentSettingsAct[] = [];
    const outcome = await runSetupSteps(
      snapshot,
      {
        path: "personal-key",
        engine: "codex",
        gatewayUrl: "",
        apiKey: "synthetic-test-secret-002",
      },
      {
        act: async (a) => {
          calls.push(a);
          return snapshot;
        },
        read: async () => snapshot,
        readLanes: () => [],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 50,
        checkTimeoutMs: 50,
      },
    );
    expect(calls).toEqual([]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok && "failedStep" in outcome) {
      expect(outcome.failedStep).toBe("credential");
    }
  });

  test("saves a separate personal key lane and retry never re-writes its key", async () => {
    const calls: AgentSettingsAct[] = [];
    let settled = false;
    const subscription = makeProvider({
      installed: true,
      status: "Authenticated",
      signedIn: true,
      inference: { credential: "subscription", gateway: "" },
    });
    const personal = makeProvider({
      id: LaneId.make("codex-personal"),
      installed: true,
      inference: { credential: "personal-key", gateway: "" },
    });
    let state = makeSnapshot([subscription, personal]);

    const act = async (action: AgentSettingsAct) => {
      calls.push(action);
      if (action.kind === "set-environment") {
        state = makeSnapshot([
          subscription,
          {
            ...personal,
            status: "Ready",
            environment: [{ name: "OPENAI_API_KEY", secret: true }],
          },
        ]);
      }
      return state;
    };

    let latestSteps: readonly SetupStepStatus[] = [];
    const first = await runSetupSteps(
      state,
      {
        path: "personal-key",
        engine: "codex",
        gatewayUrl: "",
        apiKey: "synthetic-test-secret-003",
      },
      {
        act,
        read: async () => state,
        readLanes: () => [],
        onSteps: (steps) => {
          latestSteps = steps;
        },
        onKeyWriteSettled: () => {
          settled = true;
        },
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 50,
        checkTimeoutMs: 0,
      },
    );

    expect(settled).toBe(true);
    // Only the model check failed. The key write already succeeded.
    expect(first.ok).toBe(false);
    if (!first.ok && "failedStep" in first) {
      expect(first.failedStep).toBe("check");
    }
    const credStep = latestSteps.find((s) => s.id === "credential");
    expect(credStep?.state).toBe("receipt");
    expect(credStep?.fact).toBe("saved");

    // Retry with cleared apiKey never writes set-environment again.
    calls.length = 0;
    const second = await runSetupSteps(
      state,
      {
        path: "personal-key",
        engine: "codex",
        gatewayUrl: "",
        apiKey: "",
      },
      {
        act,
        read: async () => state,
        readLanes: () => [{ ...readyLane, id: personal.id, pays: "personal-key" }],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 50,
        checkTimeoutMs: 50,
      },
    );
    expect(second).toEqual({ ok: true });
    expect(calls.map((c) => c.kind)).toEqual(["refresh-provider"]);
  });
});

describe("bounded waits and host-work notices (Item 4)", () => {
  test("bounds a hung read by remaining deadline and aborts its signal", async () => {
    let seenSignal: AbortSignal | undefined;
    const state = makeSnapshot([
      makeProvider({
        installed: true,
        status: "Ready",
        inference: { credential: "subscription", gateway: "" },
      }),
    ]);

    const started = Date.now();
    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        engine: "codex",
        gatewayUrl: "https://aperture.firm.ts.net",
        apiKey: "",
      },
      {
        act: async () => state,
        read: async (signal?: AbortSignal) => {
          seenSignal = signal;
          // Hang forever unless bounded by timeout/abort.
          return await new Promise<AgentSettingsSnapshot>(() => {});
        },
        readLanes: () => [],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        routeTimeoutMs: 40,
      },
    );

    expect(Date.now() - started).toBeLessThan(1000);
    expect(seenSignal?.aborted).toBe(true);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok && "failedStep" in outcome) {
      expect(outcome.failedStep).toBe("route");
    }
  });

  test("cancelling aborts an in-flight act immediately via its signal", async () => {
    let seenActSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const state = makeSnapshot([
      makeProvider({
        installed: false,
        inference: { credential: "subscription", gateway: "" },
      }),
    ]);

    const promise = runSetupSteps(
      state,
      {
        path: "subscription",
        engine: "codex",
        gatewayUrl: "",
        apiKey: "",
      },
      {
        act: async (_action, signal?: AbortSignal) => {
          seenActSignal = signal;
          return await new Promise<AgentSettingsSnapshot>(() => {});
        },
        read: async () => state,
        readLanes: () => [],
        onSteps: () => {},
        signal: controller.signal,
        sleep: instantSleep,
        installTimeoutMs: 5000,
      },
    );

    await waitFor(() => expect(seenActSignal).toBeDefined());
    controller.abort();
    const outcome = await promise;
    expect(seenActSignal?.aborted).toBe(true);
    expect(outcome).toEqual({ ok: false, cancelled: true });
  });

  test("switching path or unmounting mid-run reports admitted host install/sign-in instead of pretending it stopped", async () => {
    const installingSnapshot = makeSnapshot([
      makeProvider({
        installed: false,
        installation: {
          phase: "downloading",
          operationId: "op-live",
          downloadedBytes: 10,
          totalBytes: 100,
          version: null,
          installedVersion: null,
          canRemove: false,
          message: "Downloading Codex.",
        },
      }),
    ]);
    const initial = makeSnapshot([makeProvider({ installed: false })]);
    const leftRunning: string[] = [];

    const view = render(
      <PeaSetupFrame
        snapshot={initial}
        lanes={[]}
        disabled={false}
        apply={async () => installingSnapshot}
        refresh={async () => installingSnapshot}
        onHostWorkLeftRunning={(notice) => leftRunning.push(notice)}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Set up Codex" }));
    await waitFor(() => expect(view.getByText(/downloading 10%/i)).toBeTruthy());

    // Switching path mid-run surfaces what was left running on the host.
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("Firm gateway"));
    await waitFor(() =>
      expect(view.getByText(/Codex installation is still running on the host/i)).toBeTruthy(),
    );

    // Starting again and unmounting mid-run reports what was left running on the host.
    const signInSnapshot = makeSnapshot([
      makeProvider({
        installed: true,
        status: "Sign-in required",
        signIn: {
          flowId: "flow-1",
          phase: "waiting",
          message: "Complete sign-in.",
        },
      }),
    ]);
    view.rerender(
      <PeaSetupFrame
        snapshot={makeSnapshot([makeProvider({ installed: true, status: "Sign-in required" })])}
        lanes={[]}
        disabled={false}
        apply={async () => signInSnapshot}
        refresh={async () => signInSnapshot}
        onHostWorkLeftRunning={(notice) => leftRunning.push(notice)}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Change setup path" }));
    fireEvent.click(await view.findByText("My subscription"));
    fireEvent.click(view.getByRole("button", { name: "Set up Codex" }));
    await waitFor(() => expect(view.getByText(/Complete sign-in/i)).toBeTruthy());

    view.unmount();
    expect(leftRunning.some((msg) => /Codex sign-in is still waiting on the host/i.test(msg))).toBe(
      true,
    );
  });
});

describe("concurrent run and save guards (Item 6)", () => {
  test("synchronous double-click on Set up only starts one run", async () => {
    const initial = makeSnapshot([makeProvider({ installed: false })]);
    let resolveAct: ((snap: AgentSettingsSnapshot) => void) | undefined;
    const apply = vi.fn(
      () =>
        new Promise<AgentSettingsSnapshot>((resolve) => {
          resolveAct = resolve;
        }),
    );

    const view = render(
      <PeaSetupFrame
        snapshot={initial}
        lanes={[]}
        disabled={false}
        apply={apply}
        refresh={async () => initial}
      />,
    );

    const btn = view.getByRole("button", { name: "Set up Codex" });
    // Two synchronous clicks in one tick before React re-renders with running=true.
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(apply).toHaveBeenCalledTimes(1);
    resolveAct?.(initial);
    view.unmount();
  });
});

describe("final check transient vs settled modelUnavailableReason (Item 7)", () => {
  test("keeps checking through transient model-list read failure and succeeds once recovered", async () => {
    const gateway = "https://aperture.firm.ts.net";
    const gatewayProbe = { gateway, hasModels: true };
    let poll = 0;
    let models: Lane[] = [
      needsGateway("The gateway did not answer the model-list request.", "check-again"),
    ];
    const transient = makeSnapshot(
      [
        makeProvider({
          installed: true,
          status: "Ready",
          inference: {
            credential: "gateway-key",
            gateway,
          },
        }),
      ],
      { values: { inferenceGateway: gateway }, gatewayProbe },
    );
    const recovered = makeSnapshot(
      [
        makeProvider({
          installed: true,
          status: "Ready",
          inference: { credential: "gateway-key", gateway },
        }),
      ],
      { values: { inferenceGateway: gateway }, gatewayProbe },
    );

    const outcome = await runSetupSteps(
      transient,
      { path: "gateway", engine: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act: async () => transient,
        read: async () => {
          poll += 1;
          if (poll >= 2) {
            models = [readyLane];
            return recovered;
          }
          return transient;
        },
        readLanes: () => models,
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        checkTimeoutMs: 500,
      },
    );

    expect(outcome).toEqual({ ok: true });
    expect(poll).toBeGreaterThanOrEqual(2);
  });

  test("fails immediately on a settled refusal like locked model", async () => {
    const gateway = "https://aperture.firm.ts.net";
    const gatewayProbe = { gateway, hasModels: true };
    let reads = 0;
    const locked = makeSnapshot(
      [
        makeProvider({
          installed: true,
          status: "Ready",
          inference: {
            credential: "gateway-key",
            gateway,
          },
        }),
      ],
      { values: { inferenceGateway: gateway }, gatewayProbe },
    );

    const outcome = await runSetupSteps(
      locked,
      { path: "gateway", engine: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act: async () => locked,
        read: async () => {
          reads += 1;
          return locked;
        },
        readLanes: () => [needsGateway("The gateway has locked the model.")],
        onSteps: () => {},
        signal: new AbortController().signal,
        sleep: instantSleep,
        checkTimeoutMs: 500,
      },
    );

    expect(reads).toBe(1);
    expect(outcome).toEqual({
      ok: false,
      failedStep: "check",
      reason: "The gateway has locked the model.",
    });
  });
});

describe("naming, honest cancel, and gateway tools wording (Item 8)", () => {
  test("names enabling a disabled provider in the install step and labels gateway tools as configured", () => {
    const gateway = "https://aperture.firm.ts.net";
    const disabledNotInstalled = makeSnapshot(
      [makeProvider({ enabled: false, installed: false })],
      { values: { inferenceGateway: gateway } },
    );
    const view = render(
      <PeaSetupFrame
        snapshot={disabledNotInstalled}
        lanes={[]}
        disabled={false}
        apply={async () => disabledNotInstalled}
        refresh={async () => disabledNotInstalled}
      />,
    );

    expect(view.getByText("enable & install Codex")).toBeTruthy();
    expect(view.getByText("configured")).toBeTruthy();
    expect(view.queryByText(/on by default/i)).toBeNull();
  });

  test("does not offer Cancel for an install started by another window, and awaits cancel-install and surfaces refusal for own install", async () => {
    // 1. Install already running before this run starts -> no Cancel button offered.
    const alreadyInstalling = makeSnapshot([
      makeProvider({
        installed: false,
        installation: {
          phase: "downloading",
          operationId: "op-other-window",
          downloadedBytes: 20,
          totalBytes: 100,
          version: null,
          installedVersion: null,
          canRemove: false,
          message: "Downloading Codex.",
        },
      }),
    ]);
    const otherView = render(
      <PeaSetupFrame
        snapshot={alreadyInstalling}
        lanes={[]}
        disabled={false}
        apply={async () => alreadyInstalling}
        refresh={async () => alreadyInstalling}
      />,
    );
    fireEvent.click(otherView.getByRole("button", { name: "Set up Codex" }));
    await waitFor(() => expect(otherView.getByText(/downloading 20%/i)).toBeTruthy());
    expect(otherView.queryByRole("button", { name: "Cancel installation" })).toBeNull();
    otherView.unmount();

    // 2. Install started by THIS run -> Cancel is offered, awaits host reply, and surfaces refusal.
    const initial = makeSnapshot([makeProvider({ installed: false })]);
    const startedInstalling = makeSnapshot([
      makeProvider({
        installed: false,
        installation: {
          phase: "downloading",
          operationId: "op-own",
          downloadedBytes: 15,
          totalBytes: 100,
          version: null,
          installedVersion: null,
          canRemove: false,
          message: "Downloading Codex.",
        },
      }),
    ]);
    let rejectCancel: ((err: Error) => void) | undefined;
    const apply = vi.fn(async (act: AgentSettingsAct) => {
      if (act.kind === "install") return startedInstalling;
      if (act.kind === "cancel-install") {
        return await new Promise<AgentSettingsSnapshot>((_resolve, reject) => {
          rejectCancel = reject;
        });
      }
      return startedInstalling;
    });
    const ownView = render(
      <PeaSetupFrame
        snapshot={initial}
        lanes={[]}
        disabled={false}
        apply={apply}
        refresh={async () => startedInstalling}
      />,
    );
    fireEvent.click(ownView.getByRole("button", { name: "Set up Codex" }));
    const cancelBtn = await ownView.findByRole("button", { name: "Cancel installation" });
    fireEvent.click(cancelBtn);

    // Must await cancel-install before resetting the frame.
    await waitFor(() => expect(rejectCancel).toBeDefined());
    expect(ownView.getByRole("button", { name: /^Set up Codex/ }).getAttribute("aria-busy")).toBe(
      "true",
    );

    // When host refuses cancel-install, surface refusal instead of silently resetting.
    rejectCancel?.(new Error("Install cannot be cancelled during extract."));
    await waitFor(() =>
      expect(ownView.getByText("Install cannot be cancelled during extract.")).toBeTruthy(),
    );
    ownView.unmount();
  });
});

test("setup draws the host's missing-engine sentence and install action", () => {
  const need: Lane = {
    ...readyLane,
    state: {
      is: "needs",
      what: EngineSentence.make("Codex is missing from this machine."),
      act: "install",
    },
  };
  const snapshot = makeSnapshot([makeProvider()]);
  const view = render(
    <PeaSetupFrame
      snapshot={snapshot}
      lanes={[need]}
      disabled={false}
      apply={async () => snapshot}
      refresh={async () => snapshot}
    />,
  );
  expect(view.getByText("Codex is missing from this machine.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Install engine" })).toBeTruthy();
});

test("setup shows both repair actions with the armed engine first", () => {
  const other: Lane = {
    ...readyLane,
    id: LaneId.make("other"),
    engine: "claude",
    label: "Claude with your key",
    state: { is: "needs", act: "add-key", what: EngineSentence.make("Add your Claude API key.") },
  };
  const first: Lane = {
    ...readyLane,
    label: "Codex subscription",
    state: { is: "needs", act: "sign-in", what: EngineSentence.make("Sign in to Codex.") },
  };
  const snapshot = makeSnapshot([makeProvider({ installed: true })]);
  const view = render(
    <PeaSetupFrame
      snapshot={snapshot}
      lanes={[other, first]}
      disabled={false}
      apply={async () => snapshot}
      refresh={async () => snapshot}
    />,
  );
  const rows = view.getByRole("group", { name: "Engines that need attention" });
  expect(rows.textContent).toMatch(/Sign in to Codex.*Add your Claude API key/);
  expect(view.getByRole("button", { name: "Sign in" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Add API key" })).toBeTruthy();
});
