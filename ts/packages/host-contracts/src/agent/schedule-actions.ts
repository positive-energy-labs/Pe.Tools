import type { Command } from "./command.ts";
import { z } from "zod";

export const scheduleReadingRoute = "schedules.readings";
export const scheduleReads = {
  "schedule.grid.catalog": {
    via: { route: scheduleReadingRoute },
    catalogEffect: "Read",
    title: "List schedules that can open as a sheet of values",
    finds: ["schedules", "which schedules", "open a schedule"],
    says: "Read schedules from the exact selected document without changing authored Work.",
    dirties: [],
    needs: "project-document",
    effect: "query",
    input: z.object({}),
  },
  "schedule.grid.snapshot": {
    via: { route: "schedules.readings" },
    catalogEffect: "Read",
    title: "Read a schedule as an editable sheet",
    finds: [
      "open the schedule",
      "schedule values",
      "edit schedule cells",
      "fill in the schedule",
      "schedule grid",
    ],
    says: "Read one schedule and its bindings. Returns an immutable reading ID and the workspace ID used to find retained snapshots.",
    dirties: [],
    needs: "project-document",
    effect: "query",
    input: z.object({
      scheduleId: z.number().int().optional(),
      scheduleName: z.string().optional(),
      maxRows: z.number().int().min(1).max(2000).default(200),
    }),
  },
  "schedule.grid.history": {
    via: { route: "schedules.readings" },
    catalogEffect: "Read",
    title: "List past readings of a schedule",
    finds: [
      "schedule history",
      "earlier values",
      "what did the schedule say before",
      "old schedule",
    ],
    says: "List every retained schedule reading of a subject Work address, newest first: its History. Each row's id opens with schedule.grid.saved.",
    dirties: [],
    needs: "nothing",
    effect: "query",
    input: z.object({ workspaceId: z.string().min(1) }),
  },
  "schedule.grid.saved": {
    via: { route: "schedules.readings" },
    catalogEffect: "Read",
    title: "Reopen a past schedule reading",
    finds: ["old schedule reading", "schedule as it was", "past schedule"],
    says: "Read an original immutable schedule snapshot and its exact target without Revit.",
    dirties: [],
    needs: "nothing",
    effect: "query",
    input: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }),
  },
} as const satisfies Record<string, Command>;
