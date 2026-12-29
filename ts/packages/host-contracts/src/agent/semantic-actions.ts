import { z } from "zod";
import { familyActions, familyReads } from "./family-actions.ts";
import { instancesActions, instancesReading, instancesSessionSelection } from "./instances.ts";
import { derivePodsApplyInput, podsActions, scheduleApplyInputSchema } from "./pods-actions.ts";
import { scheduleReads } from "./schedule-actions.ts";
import { sheetCommands } from "./slots/sheet-command.ts";
import { executionTargetSchema } from "./target.ts";
import { workIntent, workWriteCommands } from "./write-intent.ts";

import { hostOpCatalog } from "../../generated/host-catalog.generated.ts";
import { isReadEffect } from "../contracts/index.ts";
import { builtinLocalCatalog, type HostLocalCatalogEntry } from "../operation-types.ts";
import { workKeySchema } from "./route-state.ts";

import type { Command } from "./command.ts";

export const actionAdmissionSchema = z.strictObject({
  id: z.string().min(1),
  key: z.string().min(1),
  target: executionTargetSchema,
  input: z.record(z.string(), z.unknown()),
});
export type ActionAdmission = z.infer<typeof actionAdmissionSchema>;
export const ADMISSION_RESEND_HEADER = "x-pe-admission-resend";

import { catalogWorkCommands } from "./catalog-work.ts";
import { workCommand, type Tool } from "./command.ts";
import { familiesRouteState } from "./families.ts";
import { podsRouteState, settingsFileActions, settingsRouteState } from "./settings.ts";
import { decisionsCommands } from "./decision.ts";
import { findingsCommands, findingsWork } from "./slots/findings.ts";
export const builtinTools = {
  pods: {
    name: "pods",
    says: podsRouteState.description,
    work: {
      ...podsRouteState,
      editable: [
        ["writeIntent", "*"],
        ["fields", "*"],
      ],
    },
    commands: {
      "settings.observe": workCommand("pods", familyActions["settings.observe"]),
      "settings.write": workCommand("pods", familyActions["settings.write"]),
      ...workWriteCommands("pods", "schedule.apply", podsActions["schedule.apply"], {
        derive: (work) => derivePodsApplyInput(work, "schedule.apply", scheduleApplyInputSchema),
      }),
      ...workIntent("pods", "schedule.capture", podsActions["schedule.capture"]),
    },
  },
  settings: {
    name: "settings",
    says: settingsRouteState.description,
    work: {
      ...settingsRouteState,
      editable: [
        ["writeIntent", "*"],
        ["fields", "*"],
      ],
    },
    commands: {
      "settings.adopt": workCommand("settings", settingsFileActions["settings.adopt"]),
      "settings.apply": workCommand("settings", settingsFileActions["settings.apply"]),
    },
  },
  families: {
    name: "families",
    says: familiesRouteState.description,
    work: {
      ...familiesRouteState,
      editable: [["writeIntent", "*"], ["cells", "*"], ["patch"], ["scope"]],
    },
    commands: {
      "families.read": familyActions["families.read"],
      "families.cancel-read": familyActions["families.cancel-read"],
      ...workIntent("families", "families.capture", familyActions["families.capture"]),
      "families.plan": workCommand("families", familyActions["families.plan"]),
      ...workWriteCommands("families", "families.apply", familyActions["families.apply"]),
      "families.save-draft": workCommand("families", familyActions["families.save-draft"]),
    },
  },
  decisions: {
    name: "decisions",
    says: "Judgments the team recorded in the shared project folder",
    commands: decisionsCommands,
  },
  findings: {
    name: "findings",
    says: findingsWork.description,
    work: findingsWork,
    commands: findingsCommands,
  },
  instances: {
    name: "instances",
    says: "Revit sessions and document lifecycle",
    commands: Object.fromEntries(
      Object.entries(instancesActions).map(([key, definition]) => [
        key,
        {
          ...definition,
          announce: true as const,
          target: (input: unknown) => {
            const selection = instancesSessionSelection(input);
            return selection
              ? { kind: "sdk-session" as const, selection }
              : { kind: "host" as const };
          },
        },
      ]),
    ) as {
      [K in keyof typeof instancesActions]: (typeof instancesActions)[K] & {
        announce: true;
        target(input: unknown): import("./target.ts").ExecutionTarget;
      };
    },
  },
} satisfies Record<string, Tool>;
const builtinCommandHead = {
  "work.start": {
    catalogEffect: "SessionWrite",
    title: "Start a shared draft",
    finds: ["start work", "new draft", "begin editing"],
    says: "Start this Work",
    needs: "nothing",
    effect: "command",
    dirties: [],
    input: z.object({ key: workKeySchema, seed: z.json() }),
  } as const,
  ...catalogWorkCommands,
};
export const builtinCommands = {
  ...builtinCommandHead,
  ...sheetCommands,
  ...builtinTools.pods.commands,
  ...builtinTools.settings.commands,
  ...builtinTools.families.commands,
  ...builtinTools.decisions.commands,
  ...builtinTools.findings.commands,
  ...builtinTools.instances.commands,
};

export const actionControls = {
  "action.read": {
    via: { route: "actions.read" },
    catalogEffect: "Read",
    title: "See what a command did",
    finds: [
      "what did that do",
      "did it finish",
      "did it work",
      "receipt",
      "result",
      "outcome",
      "timed out",
      "last command",
      "what happened",
      "status of a command",
      "did that change anything",
      "still spinning",
      "crashed",
      "did it save",
      "quit halfway",
      "is it still going",
      "did it save",
      "rolled back",
    ],
    says: "Read the original action and its individual file/native/publication outcomes without Revit.",
    dirties: ["receipts"],
    needs: "nothing",
    effect: "query",
    input: z.object({ id: z.string().min(1) }),
  },
  "action.cancel": {
    via: { route: "action.cancel" },
    catalogEffect: "SessionWrite",
    title: "Stop what is running",
    finds: [
      "cancel",
      "stop",
      "abort",
      "kill it",
      "taking too long",
      "still running",
      "hung command",
      "never mind",
    ],
    says: "Stop the running action at the operation's next checkpoint. Work already written to Revit stands.",
    dirties: ["receipts"],
    needs: "nothing",
    effect: "command",
    input: z.object({ id: z.string().min(1) }),
  },
} as const satisfies Record<string, Command>;

export type LocalCatalog = readonly HostLocalCatalogEntry<string>[];
const hostActionHead = (local: LocalCatalog) =>
  ({
    "ops.read": {
      via: { route: "operation.call" },
      native: [...hostOpCatalog, ...local]
        .filter((op) => isReadEffect(op.effect))
        .map((op) => op.key),
      title: "Run one read-only Revit operation by name",
      finds: ["native operation", "raw operation", "read operation"],
      says: "Read one native operation through the guarded operation door.",
      needs: "nothing",
      effect: "query",
      dirties: [],
      input: z.object({
        op: z
          .object({
            key: z.string(),
            effect: z.string().refine(isReadEffect, "ops.read requires a native Read"),
          })
          .passthrough(),
        request: z.unknown(),
      }),
    } as const,
  }) satisfies Record<string, Command>;
const hostActionTail = {
  ...actionControls,
  "family.saved": familyReads["family.saved"],
  "parameter-links.read": workCommand("parameter-links", familyReads["parameter-links.read"]),
  ...scheduleReads,
  "instances.read": instancesReading,
} satisfies Record<string, Command>;
export const withHostActions = <const C extends Record<string, Command>>(
  registered: C,
  local: LocalCatalog,
) => ({
  ...hostActionHead(local),
  ...registered,
  ...hostActionTail,
});
export const builtinHostActions = withHostActions(builtinCommands, builtinLocalCatalog);
