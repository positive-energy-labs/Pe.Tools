import { LaneId } from "@pe/agent-contracts/pea-session";
import { useState } from "react";
import { Switcher } from "@pe/kit/lang/switcher";
import { SettingsBody } from "#/machine/body";
import { UpdateGroup } from "#/machine/update";
import { MACHINE_SEEDS } from "../machine/open-examples";
import { ProviderSettings } from "#/machine/provider-settings";
import { needs, sampleLane } from "#/machine/lane-samples";
import type { AgentSettingsField, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Demo } from "./exhibit";

const fieldDefaults = {
  description: null,
  choices: [],
  secret: false,
  hidden: false,
} satisfies Partial<AgentSettingsField>;
const example: AgentSettingsSnapshot = {
  spec: {
    source: { tag: "fixture", commit: "fixture" },
    general: [
      {
        ...fieldDefaults,
        driver: null,
        path: ["continueThreadsAfterServerUpdate"],
        type: "boolean",
        title: "Continue threads after server update",
        default: true,
      },
    ],
    drivers: [
      {
        driver: "codex",
        label: "Codex",
        fields: [
          {
            ...fieldDefaults,
            driver: "codex",
            path: ["binaryPath"],
            type: "string",
            title: "Binary path",
            default: "",
          },
        ],
      },
    ],
  },
  values: {},
  instances: [],
  providers: [
    {
      id: LaneId.make("codex-sub"),
      driver: "codex",
      label: "Codex",
      displayName: "Codex",
      mark: "codex",
      enabled: true,
      installed: true,
      version: "0.159.0",
      status: "Sign-in required",
      canInstall: true,
      canUpdate: false,
      canSignIn: true,
      canSignOut: false,
      values: {},
      environment: [],
    },
  ],
};

export function FirstRunSeedsDemo() {
  return (
    <Demo
      label="Agent settings"
      consumers="machine/provider-settings.tsx"
      spec="One row per engine, one column per payer and route; each cell a state or its act. Pressing an engine's name opens its setup and account in place. Sample machines: /design-system/lanes-settings."
    >
      <div data-surface="page" className="w-[680px] max-w-full">
        <ProviderSettings
          snapshot={example}
          lanes={[sampleLane("codex", "sub", needs("not-signed-in"))]}
          disabled
          apply={async () => {}}
          choose={async () => {}}
        />
      </div>
    </Demo>
  );
}

const UPDATE_SEEDS = [
  "no-revit",
  "blocked-plan",
  "waiting-plan",
  "update-downloading",
  "receipt-handoff",
  "update-failed",
  "update-check-failed",
] as const;

/** The seven update states, drawn from the one persisted fact, at the tray's 380 px. */
export function UpdateStatesDemo() {
  const [name, setName] = useState<(typeof UPDATE_SEEDS)[number] | "checking">("waiting-plan");
  const checking = name === "checking";
  const reading = MACHINE_SEEDS[checking ? "no-revit" : name];
  return (
    <Demo
      label="Update states"
      consumers="machine/update.tsx (Update group), machine/body.tsx (group state), machine/install-scrim.tsx"
      spec="idle, checking, available, ready, downloading, applying, failed: one pure derivation (machine/update-state.ts) over the host's persisted plan and receipt. A download is the first leg of an admitted apply."
    >
      <Switcher
        ariaLabel="update seed"
        value={name}
        onChange={setName}
        options={[...UPDATE_SEEDS, "checking" as const].map((value) => ({
          value,
          label: value,
          title: `the ${value} moment`,
        }))}
      />
      <div data-surface="page" className="w-[380px] px-3 py-2">
        {checking ? (
          <UpdateGroup reading={reading} fixture checking />
        ) : (
          <SettingsBody key={name} reading={reading} fixture shell="tray" group="update" />
        )}
      </div>
    </Demo>
  );
}
