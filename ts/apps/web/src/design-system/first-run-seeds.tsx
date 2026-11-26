import { useState } from "react";
import { Switcher } from "@pe/kit/lang/switcher";
import { SettingsBody } from "#/machine/body";
import { UpdateGroup } from "#/machine/update";
import { MACHINE_SEEDS } from "../machine/open-examples";
import { AgentSettingsForm } from "#/machine/agent-settings";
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
  instances: [{ id: "codex", driver: "codex", label: "codex", values: {} }],
};

export function FirstRunSeedsDemo() {
  return (
    <Demo
      label="Agent settings"
      consumers="machine/agent-settings.tsx"
      spec="The Settings group renders agent defaults and provider instances from one host-supplied field projection."
    >
      <div data-surface="page" className="w-[520px]">
        <AgentSettingsForm snapshot={example} disabled apply={async () => {}} />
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
