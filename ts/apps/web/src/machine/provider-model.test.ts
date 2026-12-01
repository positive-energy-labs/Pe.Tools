import { EngineSentence } from "@pe/agent-contracts/pea-session";
import { LaneId, type Lane } from "@pe/agent-contracts/pea-session";
import { describe, expect, test } from "vite-plus/test";
import { Schema } from "effect";
import {
  agentSettingsSpecSchema,
  type AgentSettingsSnapshot,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import generated from "../../../host/src/engine/agent-settings.generated.json";
import {
  laneBadge,
  needsAgentSettingsPolling,
  providersHeaderState,
  readGatewayState,
} from "./provider-model";

const baseSpec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);

function makeProvider(overrides: Partial<ProviderReading> = {}): ProviderReading {
  return {
    id: LaneId.make("codex"),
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

test("Settings polling follows checking state independently of provider status text", () => {
  expect(needsAgentSettingsPolling(makeSnapshot([makeProvider()]), false)).toBe(false);
  const misleadingText = makeSnapshot([makeProvider({ status: "Checking status" })]);
  expect(needsAgentSettingsPolling(misleadingText, false)).toBe(false);
  expect(needsAgentSettingsPolling(makeSnapshot([makeProvider()]), false, true)).toBe(true);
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

test("the Settings badge and summary render the lane statement", () => {
  const lane: Lane = {
    id: LaneId.make("fixture"),
    engine: "codex",
    pays: "subscription",
    via: { kind: "direct" },
    label: "Codex",
    state: { is: "needs", what: EngineSentence.make("Codex is not installed."), act: "install" },
  };
  expect(laneBadge(lane)).toEqual({ text: "not installed", tone: "caution" });
  expect(providersHeaderState([lane], { remote: true, error: false })).toEqual(laneBadge(lane));
  const ready: Lane = { ...lane, state: { is: "ready", models: [{ model: "a", label: "A" }] } };
  expect(providersHeaderState([ready], { remote: true, error: false })).toEqual({
    text: "1 ready",
    tone: "done",
  });
});
