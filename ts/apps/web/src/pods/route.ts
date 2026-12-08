import * as contracts from "./contract.ts";
import type { ContextOf, Verbs } from "@pe/web-kernel/route";
import { handle } from "@pe/agent-contracts/handle";
import { read, localField, subjectSchema, hostRead } from "@pe/agent-contracts/route";
import { z } from "zod";
import { memberWork, settingsRouteState, type Immutable } from "@pe/agent-contracts";
import { route } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";
import { draw } from "@pe/web-kernel/route/draw";

import {
  podsArgs,
  podMemberCode,
  podMemberOfCode,
} from "../../../../packages/agent-contracts/src/pods-read.ts";

export const podsViewSchema = z.enum(["all", "schedules", "schedule-capture", "families"]);
export type PodsView = z.infer<typeof podsViewSchema>;

/** The open member: the subject's one id, a `name` SubjectRef `[pod, path]` (ADR 0035 rule 2). */
export const member = (page: { member: Immutable<z.output<ReturnType<typeof subjectSchema>>> }) =>
  page.member.kind === "ids" ? podMemberOfCode(page.member.ids[0]) : null;
/** A verb on a member refuses before one is chosen: its command's input requires the member. */
const chosen = (page: Parameters<typeof member>[0]) => {
  const ref = member(page);
  if (!ref) throw Error("Choose a Pod member first");
  return ref;
};
export const loaded = read(
  hostRead(contracts.author),
  (page: Parameters<typeof member>[0] & { runs: "member" | "pod" }) => ({
    pod: member(page)?.pod ?? "",
    path: member(page)?.path ?? "",
    runs: page.runs,
  }),
);
export const inventory = read(hostRead(contracts.roster));
export const fields = {
  member: localField(subjectSchema(1), { kind: "ids", ids: [] }, "subject"),
};
export const query = {
  runs: localField(podsArgs.shape.runs, "member", "query"),
  view: localField(podsViewSchema, "all", "query"),
};
type Page = typeof fields & typeof query;
export type PodsVerbs = Verbs<"captureSchedule" | "captureFamily", "runSchedule" | "runFamily">;
export type PodsContext = ContextOf<
  Page,
  typeof loaded,
  typeof settingsRouteState,
  never,
  PodsVerbs
>;
export type PodsRosterContext = ContextOf<Page, typeof inventory, typeof settingsRouteState, never>;
export const module = route({
  key: "pods",
  name: "Pods",
  needs: "host",
  optionalTarget: "document",
  focus: null,
  host: "./host.ts",
  directory: {
    group: "Ask / automate",
    summary: "Author a Pod member and inspect its runs.",
    label: "Pods",
    exposure: "Preview",
    runtimeNeed: "Host catalogue; Revit depends on the pod",
    icon: "Settings2",
    aliases: ["Pods"],
    listed: true,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: false },
  },
  subject: {
    field: "member",
    noun: "member",
    multiple: false,
    pane: "members",
    read: inventory,
    options: (data) =>
      data.pods.flatMap((pod) =>
        pod.members.map((entry) => ({
          id: podMemberCode({ pod: pod.id, path: entry.path }),
          label: `${pod.name} · ${entry.path}`,
        })),
      ),
  },
  fields,
  query,
  core: loaded,
  // The core is the member's Goal: what is left before a run can consume the saved bytes.
  goal: loaded,
  reads: { inventory },
  title: (ctx) => {
    const ref = member(ctx.page.read());
    return ref ? `${ref.pod} · ${ref.path}` : null;
  },
  panes: {
    sheet: {
      title: "Member fields",
      purpose: "Edit the member’s arbitrary JSON over its saved bytes",
      body: "scroll",
      draw: draw("scroll", () => import("./fields.tsx"), "MemberFields"),
      verbs: ["runSchedule", "captureSchedule", "runFamily", "captureFamily"],
    },
    members: {
      column: "start",
      width: 300,
      subjectList: true,
      title: "Members",
      purpose: "Browse installed Pod members",
      read: inventory,
      body: "scroll",
      draw: draw("scroll", () => import("./drawing.tsx"), "Members"),
    },
    goal: {
      title: "Goal",
      purpose: "See what remains before a run",
      kernel: "goal",
      body: "scroll",
      height: 240,
      draw: () => scrollBody(null),
    },
    runs: {
      column: "end",
      width: 320,
      title: "Runs",
      purpose: "Inspect member or Pod runs",
      body: "scroll",
      draw: draw("scroll", () => import("./drawing.tsx"), "Runs"),
    },
  },
  edits: {
    work: settingsRouteState,
    key: (page) => {
      const ref = member(page);
      return ref ? memberWork(ref) : null;
    },
    // Open saved bytes seeds Work before adopting the verified member (settings.observe).
    seed: () => settingsRouteState.schema.parse({}),
    value: "work",
    owners: {},
    input: z.never(),
    patches: () => [],
    history: z.object({ label: z.string() }),
    describe: (history) => ({ label: history.label }),
  },
  verbs: {
    open: {
      handle: handle("settings.observe"),
      label: "Open saved bytes",
      input: ({ page, value }) => ({
        member: chosen(page),
        sha256: value?.member?.sha256,
        replaceEdits: false,
      }),
    },
    adopt: {
      handle: handle("settings.observe"),
      label: "Adopt disk bytes and replace edits",
      input: ({ page, value }) => ({
        member: chosen(page),
        sha256: value?.member?.sha256,
        replaceEdits: true,
      }),
    },
    save: { handle: handle("settings.write"), label: "Save staged member", input: () => ({}) },
    saveNew: {
      handle: handle("settings.write"),
      label: "Save as new member",
      input: ({ page }) => {
        const ref = member(page);
        return ref
          ? {
              destination: {
                pod: ref.pod,
                path: ref.path.replace(/(\.json)?$/, `.${crypto.randomUUID()}.json`),
              },
            }
          : {};
      },
    },
    runSchedule: {
      handle: handle("schedule.apply"),
      label: "Run schedule",
      present: (_result, { page }) => {
        const ref = member(page);
        return {
          sentence: ref
            ? `Create schedule(s) from ${ref.pod} · ${ref.path}`
            : "Create schedule(s) from Pod member",
          rows: ref ? [`${ref.pod}:${ref.path}`] : [],
        };
      },
    },
    captureSchedule: {
      handle: handle("schedule.capture"),
      label: "Capture schedule",
    },
    runFamily: {
      handle: handle("family.apply"),
      label: "Run family",
      present: (_result, { page }) => {
        const ref = member(page);
        return {
          sentence: ref
            ? `Reconcile active family to ${ref.pod} · ${ref.path}`
            : "Reconcile active family to Pod member",
          rows: ref ? [`${ref.pod}:${ref.path}`] : [],
        };
      },
    },
    captureFamily: {
      handle: handle("family.capture"),
      label: "Capture family",
    },
  },
  band: ["open", "adopt", "save", "saveNew"],
});
