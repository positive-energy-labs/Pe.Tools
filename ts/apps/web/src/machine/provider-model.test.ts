import { describe, expect, test } from "vite-plus/test";
import { Schema } from "effect";
import {
  agentSettingsSpecSchema,
  type AgentSettingsSnapshot,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import generated from "../../../host/src/engine/agent-settings.generated.json";
import {
  canAnyEngineAnswer,
  credentialAndRouteSummary,
  isProviderReady,
  needsAgentSettingsPolling,
  peaReadiness,
  providersHeaderState,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";

const baseSpec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);

function makeProvider(overrides: Partial<ProviderReading> = {}): ProviderReading {
  return {
    id: "codex",
    driver: "codex",
    label: "Codex",
    displayName: "Codex",
    mark: "codex",
    enabled: true,
    installed: true,
    status: "Ready",
    signedIn: false,
    canInstall: false,
    canUpdate: false,
    canSignIn: true,
    canSignOut: false,
    values: {},
    environment: [],
    inference: {
      credential: "gateway-key",
      gateway: "https://aperture.firm.ts.net",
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

describe("readGatewayState", () => {
  test("treats the default example placeholder as no firm gateway", () => {
    const snapshot = makeSnapshot([], {
      spec: {
        ...baseSpec,
        general: [
          {
            path: ["inferenceGateway"],
            type: "string",
            title: "Inference gateway URL",
            description: null,
            choices: [],
            default: "",
            secret: false,
            driver: null,
            hidden: false,
            placeholder: "https://aperture.example.ts.net",
          },
          ...baseSpec.general,
        ],
      },
      values: { inferenceGateway: "" },
    });
    expect(readGatewayState(snapshot)).toEqual({
      override: "",
      firm: "",
      configured: "",
      applied: "",
      host: null,
      source: "none",
    });
  });

  test("reads firm gateway from placeholder and respects override and direct bypass", () => {
    const withFirmSpec = {
      ...baseSpec,
      general: [
        {
          path: ["inferenceGateway"] as const,
          type: "string" as const,
          title: "Inference gateway URL",
          description: null,
          choices: [],
          default: "",
          secret: false,
          driver: null,
          hidden: false,
          placeholder: "https://aperture.firm.ts.net",
        },
        ...baseSpec.general,
      ],
    };
    const firmOnly = readGatewayState(
      makeSnapshot([], { spec: withFirmSpec, values: { inferenceGateway: "" } }),
    );
    expect(firmOnly.configured).toBe("https://aperture.firm.ts.net");
    expect(firmOnly.source).toBe("firm");
    expect(firmOnly.host).toBe("aperture.firm.ts.net");

    const bypassed = readGatewayState(
      makeSnapshot([], { spec: withFirmSpec, values: { inferenceGateway: "direct" } }),
    );
    expect(bypassed.configured).toBe("");
    expect(bypassed.source).toBe("direct");

    const overridden = readGatewayState(
      makeSnapshot([], {
        spec: withFirmSpec,
        values: { inferenceGateway: "https://custom.ts.net" },
      }),
    );
    expect(overridden.configured).toBe("https://custom.ts.net");
    expect(overridden.source).toBe("override");
    expect(overridden.host).toBe("custom.ts.net");
  });
});

describe("readiness test (isProviderReady / canAnyEngineAnswer)", () => {
  const codexModel: OfferedModel = {
    instanceId: "codex",
    provider: "Codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    enabled: true,
  };

  test("ready when enabled, installed, runnable credential, and offered enabled model", () => {
    const codex = makeProvider();
    expect(isProviderReady(codex, [codexModel])).toBe(true);
    expect(canAnyEngineAnswer(makeSnapshot([codex]), [codexModel])).toBe(true);
  });

  test("not ready when not installed", () => {
    const codex = makeProvider({ installed: false });
    expect(isProviderReady(codex, [codexModel])).toBe(false);
    expect(canAnyEngineAnswer(makeSnapshot([codex]), [codexModel])).toBe(false);
  });

  test("not ready when disabled", () => {
    const codex = makeProvider({ enabled: false });
    expect(isProviderReady(codex, [codexModel])).toBe(false);
  });

  test("not ready when credential is none", () => {
    const codex = makeProvider({
      inference: { credential: "none", gateway: "", pending: false },
    });
    expect(isProviderReady(codex, [codexModel])).toBe(false);
  });

  test("not ready when modelUnavailableReason is present", () => {
    const codex = makeProvider({
      inference: {
        credential: "gateway-key",
        gateway: "https://aperture.firm.ts.net",
        pending: false,
        modelUnavailableReason: "The gateway did not answer the model-list request.",
      },
    });
    expect(isProviderReady(codex, [codexModel])).toBe(false);
    expect(isProviderReady(codex)).toBe(false);
  });

  test("not ready when agent-models offers no enabled model for that instance", () => {
    const codex = makeProvider();
    expect(isProviderReady(codex, [])).toBe(false);
    expect(isProviderReady(codex, [{ ...codexModel, enabled: false }])).toBe(false);
    // Settled "Ready" row without a catalog must not claim readiness.
    expect(isProviderReady(codex, undefined)).toBe(false);
  });

  test("unmanaged instance with Check required is ready when an enabled offered model exists (Item 5)", () => {
    const unmanaged = makeProvider({
      id: "custom-office",
      driver: "antigravity",
      inference: undefined,
      enabled: true,
      installed: true,
      signedIn: false,
      status: "Check required",
    });
    expect(
      isProviderReady(unmanaged, [
        {
          instanceId: "custom-office",
          provider: "Office",
          model: "custom-1",
          label: "Custom 1",
          enabled: true,
        },
      ]),
    ).toBe(true);
    expect(isProviderReady(unmanaged, [])).toBe(false);
  });

  test("peaReadiness distinguishes checking, ready, and setup and drops old models on failed read (Item 5)", () => {
    const snap = makeSnapshot([makeProvider()]);
    // Cold load: snapshot or models still loading -> checking (no flash).
    expect(
      peaReadiness(undefined, { modelsState: "checking", models: undefined, settingsError: false }),
    ).toBe("checking");
    expect(
      peaReadiness(snap, { modelsState: "checking", models: undefined, settingsError: false }),
    ).toBe("checking");
    // Ready only when both snapshot and offered models settle with an answerable engine.
    expect(
      peaReadiness(snap, { modelsState: "ready", models: [codexModel], settingsError: false }),
    ).toBe("ready");
    // Failed catalog read never counts old models.
    expect(
      peaReadiness(snap, { modelsState: "failed", models: [codexModel], settingsError: false }),
    ).toBe("setup");
    // Ready catalog with no matching enabled model -> setup.
    expect(peaReadiness(snap, { modelsState: "ready", models: [], settingsError: false })).toBe(
      "setup",
    );
    // Pending route change is not ready yet; provider still checking status holds in checking.
    expect(
      isProviderReady(
        makeProvider({
          inference: {
            credential: "gateway-key",
            gateway: "https://aperture.firm.ts.net",
            pending: true,
          },
        }),
        [codexModel],
      ),
    ).toBe(false);
    expect(
      peaReadiness(
        makeSnapshot([makeProvider({ installed: undefined, status: "Checking status" })]),
        { modelsState: "ready", models: [], settingsError: false },
      ),
    ).toBe("checking");
  });

  test("accepts subscription, personal-key, firm-key, and custom authenticated instances", () => {
    expect(
      isProviderReady(
        makeProvider({
          inference: { credential: "subscription", gateway: "", pending: false },
        }),
        [codexModel],
      ),
    ).toBe(true);
    expect(
      isProviderReady(
        makeProvider({
          inference: { credential: "personal-key", gateway: "", pending: false },
        }),
        [codexModel],
      ),
    ).toBe(true);
    expect(
      isProviderReady(
        makeProvider({
          inference: { credential: "firm-key", gateway: "", pending: false },
        }),
        [codexModel],
      ),
    ).toBe(true);
    expect(
      isProviderReady(
        makeProvider({
          id: "office",
          driver: "antigravity",
          inference: undefined,
          signedIn: true,
          status: "Authenticated",
        }),
        [{ ...codexModel, instanceId: "office" }],
      ),
    ).toBe(true);
  });

  test("hides host-locked disabled claudeAgent duplicate when pea-claude is present", () => {
    const snap = makeSnapshot([
      makeProvider({ id: "codex" }),
      makeProvider({
        id: "pea-claude",
        driver: "claudeAgent",
        displayName: "Claude",
        mark: "claude",
      }),
      makeProvider({
        id: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        mark: "claude",
        enabled: false,
      }),
    ]);
    expect(visibleProviders(snap).map((p) => p.id)).toEqual(["codex", "pea-claude"]);
  });
});

describe("providersHeaderState", () => {
  const codexModel: OfferedModel = {
    instanceId: "codex",
    provider: "Codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    enabled: true,
  };

  test("reports fixture when not remote and unavailable on initial error", () => {
    expect(providersHeaderState(undefined, { remote: false, error: false })).toEqual({
      text: "fixture",
    });
    expect(providersHeaderState(undefined, { remote: true, error: true })).toEqual({
      text: "unavailable",
      tone: "caution",
    });
  });

  test("reports count when engines can answer", () => {
    const codex = makeProvider();
    const claude = makeProvider({
      id: "pea-claude",
      driver: "claudeAgent",
      displayName: "Claude",
      mark: "claude",
      inference: {
        credential: "gateway-key",
        gateway: "https://aperture.firm.ts.net",
        pending: false,
        modelUnavailableReason:
          "The gateway lists no matching model that works without signing in.",
      },
    });
    expect(
      providersHeaderState(makeSnapshot([codex]), {
        remote: true,
        error: false,
        models: [codexModel],
      }),
    ).toEqual({ text: "1 ready", tone: "done" });

    expect(
      providersHeaderState(makeSnapshot([codex, claude]), {
        remote: true,
        error: false,
        models: [codexModel],
      }),
    ).toEqual({ text: "1/2 ready" });
  });

  test("reports the one thing wrong when no engine can answer", () => {
    expect(
      providersHeaderState(makeSnapshot([makeProvider({ installed: false })]), {
        remote: true,
        error: false,
        models: [],
      }),
    ).toEqual({ text: "not installed", tone: "caution" });

    expect(
      providersHeaderState(
        makeSnapshot([
          makeProvider({
            inference: {
              credential: "gateway-key",
              gateway: "https://bad.invalid",
              pending: false,
              modelUnavailableReason: "The gateway did not answer the model-list request.",
            },
          }),
        ]),
        { remote: true, error: false, models: [] },
      ),
    ).toEqual({ text: "gateway unreachable", tone: "caution" });

    expect(
      providersHeaderState(
        makeSnapshot([
          makeProvider({
            status: "Sign-in required",
            inference: { credential: "none", gateway: "", pending: false },
          }),
        ]),
        { remote: true, error: false, models: [] },
      ),
    ).toEqual({ text: "sign-in needed", tone: "caution" });
  });

  test("needsAgentSettingsPolling stops when all providers are settled", () => {
    expect(needsAgentSettingsPolling(makeSnapshot([makeProvider()]), false)).toBe(false);
    expect(
      needsAgentSettingsPolling(
        makeSnapshot([
          makeProvider({
            inference: { credential: "gateway-key", gateway: "https://a.test", pending: true },
          }),
        ]),
        false,
      ),
    ).toBe(true);
    expect(
      needsAgentSettingsPolling(
        makeSnapshot([
          makeProvider({
            installation: {
              phase: "downloading",
              operationId: "op-1",
              downloadedBytes: 10,
              totalBytes: 100,
              version: null,
              installedVersion: null,
              canRemove: false,
              message: "Downloading",
            },
          }),
        ]),
        false,
      ),
    ).toBe(true);
  });

  test("formats credential and route in plain words", () => {
    expect(credentialAndRouteSummary(makeProvider())).toBe("Gateway key, via aperture.firm.ts.net");
    expect(
      credentialAndRouteSummary(
        makeProvider({
          inference: { credential: "subscription", gateway: "", pending: false },
        }),
      ),
    ).toBe("ChatGPT subscription, direct");
    expect(credentialAndRouteSummary(makeProvider({ inference: undefined }))).toBe(
      "Own environment",
    );
  });
});
