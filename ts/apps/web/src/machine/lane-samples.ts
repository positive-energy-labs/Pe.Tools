/**
 * Sample lane readings for Settings → Pea: four machines the owner reviews on
 * `/design-system/lanes-settings` and the tests read. Shaped as the host publishes them
 * (`Lanes` plus one provider row per lane); fixture only, nothing here reaches a host.
 */
import type { AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { LaneId, type Lane, type LaneChoice, type LaneNeed } from "@pe/agent-contracts/pea-session";

export type SampleMachine = {
  readonly name: string;
  readonly says: string;
  readonly lanes: readonly Lane[];
  readonly default?: LaneChoice;
  readonly snapshot: AgentSettingsSnapshot;
};

const GATEWAY = projectGatewayOrigin("https://aperture.firm.example");
const MODELS = {
  claude: [
    { model: "claude-opus-5-5", label: "Opus 5.5" },
    { model: "claude-sonnet-5-5", label: "Sonnet 5.5" },
    { model: "claude-haiku-5-5", label: "Haiku 5.5" },
  ],
  codex: [
    { model: "gpt-5.5-codex", label: "GPT-5.5 Codex" },
    { model: "gpt-5.5-codex-mini", label: "GPT-5.5 Codex mini" },
  ],
} as const;

type Way = "sub" | "key" | "firm" | "gw-sub" | "gw-key";
const WAYS: Record<Way, Pick<Lane, "pays" | "via">> = {
  sub: { pays: "subscription", via: { kind: "direct" } },
  key: { pays: "personal-key", via: { kind: "direct" } },
  firm: { pays: "firm-key", via: { kind: "direct" } },
  "gw-sub": { pays: "subscription", via: { kind: "gateway", name: GATEWAY } },
  "gw-key": { pays: "gateway-key", via: { kind: "gateway", name: GATEWAY } },
};

export const ready = { is: "ready" } as const;
export const off = { is: "off" } as const;
export const checking = { is: "checking" } as const;
export const needs = (why: LaneNeed) => ({ is: "needs", why }) as const;
type Shape = typeof ready | typeof off | typeof checking | ReturnType<typeof needs>;

export function sampleLane(engine: Lane["engine"], way: Way, shape: Shape): Lane {
  return {
    id: LaneId.make(`${engine}-${way}`),
    engine,
    ...WAYS[way],
    state: shape.is === "ready" ? { is: "ready", models: [...MODELS[engine]] } : shape,
  };
}

/** `firm` is the gateway the firm's settings offer; `mine` is one set on this machine. */
export function sampleSnapshot(
  lanes: readonly Lane[],
  gateway: { firm?: string; mine?: string } = {},
): AgentSettingsSnapshot {
  return {
    spec: {
      source: { tag: "fixture", commit: "fixture" },
      general: gateway.firm
        ? [
            {
              driver: null,
              path: ["inferenceGateway"],
              type: "string",
              title: "Inference gateway",
              description: null,
              choices: [],
              secret: false,
              hidden: false,
              default: "",
              placeholder: gateway.firm,
            },
          ]
        : [],
      drivers: [],
    },
    values: gateway.mine
      ? {
          inferenceGateway:
            gateway.mine === "direct" ? "direct" : projectGatewayOrigin(gateway.mine),
        }
      : {},
    instances: [],
    providers: lanes.map((lane) => ({
      id: lane.id,
      driver: lane.engine === "codex" ? "codex" : "claudeAgent",
      label: lane.engine === "codex" ? "Codex" : "Claude",
      displayName: lane.engine === "codex" ? "Codex" : "Claude",
      mark: lane.engine,
      enabled: lane.state.is !== "off",
      installed: !(lane.state.is === "needs" && lane.state.why === "not-installed"),
      canInstall: true,
      canUpdate: false,
      canSignIn: lane.pays === "subscription",
      canSignOut: false,
      values: {},
      environment: [],
    })),
  };
}

const machine = (
  name: string,
  says: string,
  lanes: readonly Lane[],
  choice?: LaneChoice,
  gateway?: { firm?: string; mine?: string },
): SampleMachine => ({
  name,
  says,
  lanes,
  ...(choice ? { default: choice } : {}),
  snapshot: sampleSnapshot(lanes, gateway),
});
const notInstalled = needs("not-installed");

/** Codex installing (Settings offers Cancel); Claude installed with an update waiting. */
function installing(): SampleMachine {
  const sample = machine(
    "Installing",
    "Codex is downloading; Claude works and has an update.",
    [
      sampleLane("codex", "sub", notInstalled),
      sampleLane("codex", "key", notInstalled),
      sampleLane("claude", "sub", ready),
    ],
    { lane: LaneId.make("claude-sub"), model: "claude-sonnet-5-5" },
  );
  const providers = (sample.snapshot.providers ?? []).map((row) =>
    row.mark === "codex"
      ? {
          ...row,
          installation: {
            phase: "downloading" as const,
            operationId: "sample-install",
            downloadedBytes: 42_000_000,
            totalBytes: 96_000_000,
            version: "0.130.0",
            installedVersion: null,
            canRemove: false,
            message: "Downloading Codex.",
          },
        }
      : { ...row, canUpdate: true },
  );
  return { ...sample, snapshot: { ...sample.snapshot, providers } };
}

export const SAMPLE_MACHINES = {
  coworker: machine(
    "Coworker",
    "Claude works on the firm key; Codex is not installed; the gateway has no Anthropic key.",
    [
      sampleLane("claude", "sub", needs("not-signed-in")),
      sampleLane("claude", "key", needs("key-missing")),
      sampleLane("claude", "firm", ready),
      sampleLane("claude", "gw-sub", needs("not-signed-in")),
      sampleLane("claude", "gw-key", needs("gateway-no-model")),
      sampleLane("codex", "sub", notInstalled),
      sampleLane("codex", "key", needs("key-missing")),
      sampleLane("codex", "firm", notInstalled),
      sampleLane("codex", "gw-sub", notInstalled),
      sampleLane("codex", "gw-key", notInstalled),
    ],
    { lane: LaneId.make("claude-firm"), model: "claude-sonnet-5-5" },
    { firm: `https://${GATEWAY}` },
  ),
  owner: machine(
    "Owner",
    "Both engines signed in, own keys, the gateway working; no firm key on this machine.",
    (["claude", "codex"] as const).flatMap((engine) =>
      (["sub", "key", "gw-sub", "gw-key"] as const).map((way) => sampleLane(engine, way, ready)),
    ),
    { lane: LaneId.make("codex-sub"), model: "gpt-5.5-codex" },
    { mine: `https://${GATEWAY}` },
  ),
  nothing: machine("Nothing ready", "First run: no sign-in, no key, Codex not installed.", [
    sampleLane("claude", "sub", needs("not-signed-in")),
    sampleLane("claude", "key", needs("key-missing")),
    sampleLane("codex", "sub", notInstalled),
    sampleLane("codex", "key", needs("key-missing")),
  ]),
  failure: machine(
    "Out of credit",
    "Your key and the firm key are out of credit; Codex is still checking; one way is off.",
    [
      sampleLane("claude", "sub", ready),
      sampleLane("claude", "key", needs("out-of-credit")),
      sampleLane("claude", "firm", needs("out-of-credit")),
      sampleLane("codex", "sub", checking),
      sampleLane("codex", "key", off),
      sampleLane("codex", "firm", needs("did-not-start")),
    ],
    { lane: LaneId.make("claude-sub"), model: "claude-opus-5-5" },
  ),
  installing: installing(),
} satisfies Record<string, SampleMachine>;
export type SampleMachineId = keyof typeof SAMPLE_MACHINES;
