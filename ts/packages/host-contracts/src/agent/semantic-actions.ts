import { z } from "zod";
import { familyActions, familyReads } from "./family-actions.ts";
import { instancesActions, instancesReading, instancesSessionSelection } from "./instances.ts";
import { derivePodsApplyInput, podsActions, scheduleApplyInputSchema } from "./pods-actions.ts";
import { scheduleReads } from "./schedule-actions.ts";
import { sheetCommands } from "./slots/sheet-command.ts";
import { executionTargetSchema } from "./target.ts";
import { workEntry, verbRoutes } from "./verb-route.ts";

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
      ...verbRoutes("pods", "schedule.apply", podsActions["schedule.apply"], {
        derive: (work) => derivePodsApplyInput(work, "schedule.apply", scheduleApplyInputSchema),
      }),
      "schedule.capture": workEntry("pods", "schedule.capture", podsActions["schedule.capture"]),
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
      "families.capture": workEntry(
        "families",
        "families.capture",
        familyActions["families.capture"],
      ),
      "families.plan": workCommand("families", familyActions["families.plan"]),
      ...verbRoutes("families", "families.apply", familyActions["families.apply"]),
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
import { placementBuildInputSchema } from "../build-receipt.ts";
const planKind = z
  .string()
  .min(1)
  .describe("Use placement, ducts-heal, families-apply, or the plan kind of a Work action.");
const planRef = z.strictObject({ kind: planKind, planId: z.string().min(1) });
const planCommand = <S extends z.ZodType>(title: string, says: string, input: S) =>
  ({
    catalogEffect: "ModelWrite",
    stagedPlan: true,
    title,
    finds: [title],
    says,
    input,
    needs: "project-document",
    effect: "command",
    dirties: ["snapshot"],
  }) as const satisfies Command;

const builtinCommandHead = {
  "work.stagePlan": planCommand(
    "Stage a plan",
    "Review repairs or family changes from payload.work. For placement pass payload.level and intentJson to draw draggable placeholders, or level alone to inspect an existing draft.",
    z.union([
      z.strictObject({ kind: z.literal("placement"), payload: placementBuildInputSchema }),
      z.strictObject({
        kind: planKind.refine((kind) => kind !== "placement"),
        payload: z.record(z.string(), z.unknown()),
      }),
    ]),
  ),
  "work.updatePlan": planCommand(
    "Review dragged placeholders",
    "Read the same generation after dragging. Review the new planId before committing.",
    planRef.extend({ kind: z.literal("placement") }),
  ),
  "work.commitPlan": planCommand(
    "Commit a reviewed plan",
    "Apply the stored request to the exact reviewed opening and revision. Placement converts and verifies Keep in one transaction.",
    planRef,
  ),
  "work.discardPlan": planCommand(
    "Discard a staged plan",
    "Retire this review. For placement remove only the exact pinned draft.",
    planRef,
  ),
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
