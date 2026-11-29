// @vitest-environment jsdom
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
import type { OfferedModel } from "./provider-model";
import { runSetupSteps, type SetupStepStatus } from "./setup-runner";

afterEach(cleanup);

const baseSpec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
const instantSleep = async () => {};

function makeProvider(overrides: Partial<ProviderReading> = {}): ProviderReading {
  return {
    id: "codex",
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
      credential: "none",
      gateway: "",
      pending: false,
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
    let models: OfferedModel[] = [];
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
                pending: false,
              },
            }),
          ],
          { values: { inferenceGateway: action.value } },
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
                pending: false,
              },
            }),
          ],
          { values: { inferenceGateway: "https://aperture.firm.ts.net" } },
        );
      } else if (action.kind === "refresh-provider") {
        models = [
          {
            instanceId: "codex",
            provider: "Codex",
            model: "gpt-5.4",
            label: "GPT-5.4",
            enabled: true,
          },
        ];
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
                pending: false,
              },
            }),
          ],
          { values: { inferenceGateway: "https://aperture.firm.ts.net" } },
        );
      }
      return state;
    };

    let latestSteps: readonly SetupStepStatus[] = [];
    const outcome = await runSetupSteps(
      state,
      {
        path: "gateway",
        instanceId: "codex",
        gatewayUrl: "https://aperture.firm.ts.net",
        apiKey: "",
      },
      {
        act,
        read,
        readModels: () => models,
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
    const gateway = "https://bad.invalid";
    const initial = makeSnapshot(
      [
        makeProvider({
          installed: true,
          version: "0.165.0",
          status: "Ready",
          inference: {
            credential: "gateway-key",
            gateway,
            pending: false,
            modelUnavailableReason: "The gateway did not answer the model-list request.",
          },
        }),
      ],
      { values: { inferenceGateway: gateway } },
    );

    let latestSteps: readonly SetupStepStatus[] = [];
    const outcome = await runSetupSteps(
      initial,
      { path: "gateway", instanceId: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act: async (action) => {
          calls.push(action);
          return initial;
        },
        read: async () => initial,
        readModels: () => [],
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
      reason: "The gateway did not answer the model-list request.",
    });
    expect(latestSteps.map((s) => [s.id, s.state, s.fact])).toEqual([
      ["route", "receipt", "bad.invalid"],
      ["install", "receipt", "v0.165.0"],
      ["tools", "receipt", "on by default"],
      ["check", "error", "The gateway did not answer the model-list request."],
    ]);
  });

  test("stops at failed install and retries only from the failed step", async () => {
    const calls: AgentSettingsAct[] = [];
    const gateway = "https://aperture.firm.ts.net";
    let failOnce = true;
    let state = makeSnapshot(
      [
        makeProvider({
          installed: false,
          inference: { credential: "gateway-key", gateway, pending: false },
        }),
      ],
      { values: { inferenceGateway: gateway } },
    );
    let models: OfferedModel[] = [];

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
                inference: { credential: "gateway-key", gateway, pending: false },
              }),
            ],
            { values: { inferenceGateway: gateway } },
          );
        } else {
          state = makeSnapshot(
            [
              makeProvider({
                installed: true,
                version: "0.165.0",
                status: "Ready",
                inference: { credential: "gateway-key", gateway, pending: false },
              }),
            ],
            { values: { inferenceGateway: gateway } },
          );
          models = [
            {
              instanceId: "codex",
              provider: "Codex",
              model: "gpt-5.4",
              label: "GPT-5.4",
              enabled: true,
            },
          ];
        }
      }
      return state;
    };

    const first = await runSetupSteps(
      state,
      { path: "gateway", instanceId: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act,
        read: async () => state,
        readModels: () => models,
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
      { path: "gateway", instanceId: "codex", gatewayUrl: gateway, apiKey: "" },
      {
        act,
        read: async () => state,
        readModels: () => models,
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
        inference: { credential: "none", gateway: "", pending: false },
      }),
    ]);
    let models: OfferedModel[] = [];

    const act = async (action: AgentSettingsAct) => {
      calls.push(action);
      if (action.kind === "set-environment") {
        state = makeSnapshot([
          makeProvider({
            installed: true,
            status: "Ready",
            inference: { credential: "personal-key", gateway: "", pending: false },
          }),
        ]);
        models = [
          {
            instanceId: "codex",
            provider: "Codex",
            model: "gpt-5.4",
            label: "GPT-5.4",
            enabled: true,
          },
        ];
      }
      return state;
    };

    const outcome = await runSetupSteps(
      state,
      { path: "personal-key", instanceId: "codex", gatewayUrl: "", apiKey: "sk-test-value" },
      {
        act,
        read: async () => state,
        readModels: () => models,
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
      makeProvider({ id: "codex", displayName: "Codex" }),
      makeProvider({
        id: "pea-claude",
        driver: "claudeAgent",
        displayName: "Claude",
        mark: "claude",
      }),
    ]);
    const apply = vi.fn(async () => snapshot);
    const view = render(
      <PeaSetupFrame
        snapshot={snapshot}
        models={[]}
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
});
