// The composer's model picker, the production component, fed sample lane readings: four machines
// a person really has (and one crowded one for the cap on sections that cannot answer), in a new
// draft and in a started chat. A regression surface for /design-system/lanes-picker; sample only.
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { useState } from "react";
import {
  LaneId,
  type Lane,
  type LaneChoice,
  type Lanes,
  type Model,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { composerModels, ProviderControl } from "#/chat/composer-provider";

const effort = {
  kind: "select" as const,
  id: "effort",
  label: "Reasoning effort",
  defaultValue: "medium",
  choices: ["low", "medium", "high"].map((id) => ({ id, label: id })),
};
const claudeModels: [Model, ...Model[]] = [
  { model: "opus", label: "Claude Opus 5.5", traits: [effort] },
  { model: "sonnet", label: "Claude Sonnet 5.5", traits: [effort] },
  { model: "haiku", label: "Claude Haiku 5.5" },
];
const codexModels: [Model, ...Model[]] = [
  { model: "gpt-5.5", label: "GPT-5.5", traits: [effort] },
  { model: "gpt-5.5-mini", label: "GPT-5.5 mini", traits: [effort] },
];

const lane = (
  id: string,
  engine: Lane["engine"],
  pays: Lane["pays"],
  state: Lane["state"],
  gateway?: string,
): Lane => ({
  id: LaneId.make(id),
  engine,
  pays,
  via: gateway
    ? { kind: "gateway", name: projectGatewayOrigin(`https://${gateway}`) }
    : { kind: "direct" },
  state,
});
const ready = (models: [Model, ...Model[]]) => ({ is: "ready" as const, models });
const needs = (why: Extract<Lane["state"], { is: "needs" }>["why"]) => ({
  is: "needs" as const,
  why,
});
const choose = (id: string, model: string): LaneChoice => ({ lane: LaneId.make(id), model });

export const PICKER_MACHINES = {
  coworker: {
    name: "Coworker: Claude on the firm key, Codex not installed",
    lanes: {
      default: choose("claude-firm", "sonnet"),
      lanes: [
        lane("claude-firm", "claude", "firm-key", ready(claudeModels)),
        lane("codex-sub", "codex", "subscription", needs("not-installed")),
      ],
    },
    chat: choose("claude-firm", "sonnet"),
  },
  owner: {
    name: "Owner: both engines on subscription, keys and a gateway",
    lanes: {
      default: choose("codex-sub", "gpt-5.5"),
      lanes: [
        lane("codex-sub", "codex", "subscription", ready(codexModels)),
        lane("claude-sub", "claude", "subscription", ready(claudeModels)),
        lane("codex-key", "codex", "personal-key", ready(codexModels)),
        lane("codex-gw", "codex", "subscription", ready(codexModels), "Aperture"),
        lane("claude-gw", "claude", "gateway-key", ready(claudeModels), "Aperture"),
        lane("claude-key", "claude", "personal-key", needs("key-missing")),
      ],
    },
    chat: choose("claude-gw", "opus"),
  },
  nothing: {
    name: "Nothing ready",
    lanes: {
      lanes: [
        lane("claude-sub", "claude", "subscription", needs("not-signed-in")),
        lane("codex-sub", "codex", "subscription", needs("not-installed")),
        lane("claude-firm", "claude", "firm-key", needs("key-missing")),
        lane("codex-gw", "codex", "subscription", { is: "checking" }, "Aperture"),
      ],
    },
    chat: choose("claude-sub", "sonnet"),
  },
  credit: {
    name: "One failure: the firm key is out of credit",
    lanes: {
      default: choose("claude-firm", "sonnet"),
      lanes: [
        lane("claude-firm", "claude", "firm-key", needs("out-of-credit")),
        lane("codex-sub", "codex", "subscription", ready(codexModels)),
      ],
    },
    chat: choose("claude-firm", "sonnet"),
  },
  crowded: {
    name: "Crowded: ten set up, one ready",
    lanes: {
      default: choose("claude-firm", "sonnet"),
      lanes: [
        lane("claude-sub", "claude", "subscription", needs("not-signed-in")),
        lane("claude-firm", "claude", "firm-key", ready(claudeModels)),
        lane("codex-sub", "codex", "subscription", needs("sign-in-refused")),
        lane("claude-key", "claude", "personal-key", needs("key-missing")),
        lane("codex-key", "codex", "personal-key", needs("key-refused")),
        lane("codex-firm", "codex", "firm-key", needs("out-of-credit")),
        lane("claude-gw", "claude", "gateway-key", needs("gateway-unreachable"), "Aperture"),
        lane("codex-gw", "codex", "gateway-key", needs("gateway-no-model"), "Aperture"),
        lane("codex-gw-sub", "codex", "subscription", needs("quota-exhausted"), "Aperture"),
        lane("claude-gw-sub", "claude", "subscription", { is: "off" }, "Aperture"),
      ],
    },
    chat: choose("claude-firm", "opus"),
  },
} satisfies Record<string, { name: string; lanes: Lanes; chat: LaneChoice }>;
export type PickerMachine = keyof typeof PICKER_MACHINES;

/** The started chat's model as the session reports it: its lane, live, for life. */
function startedOn(lanes: Lanes, chat: LaneChoice): SessionView["model"] {
  const lane = lanes.lanes.find(({ id }) => id === chat.lane);
  if (!lane) throw Error(`No sample lane is registered for ${chat.lane}`);
  const { state: _state, ...identity } = lane;
  return { ...chat, lane: { kind: "live", ...identity } };
}

/** The real picker on one sample machine, open, at the foot of a composer-sized column. */
export function LanesPickerSpecimen({
  machine,
  started,
  width,
}: {
  machine: PickerMachine;
  started: boolean;
  /** The composer column's width in px (388: the narrow dock); absent, the pane's width. */
  width?: number | undefined;
}) {
  const sample = PICKER_MACHINES[machine];
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState<LaneChoice>();
  const [chat, setChat] = useState(sample.chat);
  const catalog = composerModels(
    { state: "ready", observation: sample.lanes },
    started ? startedOn(sample.lanes, chat) : undefined,
    !started,
    draft,
  );
  return (
    <div className="flex min-h-[720px] flex-col justify-end gap-1 p-2" style={{ width }}>
      <p className="m-0 t-small text-ink-2">
        {sample.name} · {started ? "started chat" : "new draft"}
      </p>
      <div className="flex">
        <ProviderControl
          catalog={catalog}
          isNew={!started}
          disabled={false}
          open={open}
          onOpenChange={setOpen}
          rung={undefined}
          onPick={(choice) => (started ? setChat(choice) : setDraft(choice))}
        />
      </div>
    </div>
  );
}
