import {
  isFileWorkRoute,
  siblingWork,
  workKey,
  type WorkStepRequest,
  workTimeline,
  workTimelineSchema,
  type Caller,
  type StepRef,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { workAuthor, type Writer } from "@pe/host-core/identity";
import { z } from "zod";

import { settingOwnerNames } from "@pe/product-catalog/contracts";

import { feedDep } from "@pe/host-contracts/agent/feed";
import { FINDINGS_OWNER } from "@pe/host-contracts/agent/slots";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import type { TimelinePart } from "@pe/host-core/journal";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect } from "effect";
import type { DocumentRow } from "../session-inventory.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { readPromise } from "./read-promise.ts";

export interface TimelineSource {
  read(
    works: readonly WorkKey[],
    by: string | null,
    documents: readonly DocumentRow[],
    settingsOwners: readonly string[],
  ): Promise<TimelinePart> | TimelinePart;
  step(direction: "undo" | "redo", expected: StepRef, writer: Writer): Promise<unknown>;
}
const timelineMembers = (works: readonly WorkKey[]): WorkKey[] => {
  const bound = works.find((key) => key.binding === "document");
  const members = [
    ...new Map(
      works.flatMap((key) => (key.route === FINDINGS_OWNER ? [] : [[workKey(key), key] as const])),
    ).values(),
  ];
  return bound ? [...members, siblingWork(bound, FINDINGS_OWNER)] : members;
};
const timelineInput = workTimeline.input.extend({ by: z.string().nullable() });
type Input = z.output<typeof timelineInput>;

export function hostTimeline(
  workspace: RouteWorkspace,
  documents: () => Promise<readonly DocumentRow[]>,
  home?: TimelineSource,
) {
  const members = ({ works, document }: Pick<Input, "works" | "document">) =>
    timelineMembers(
      document
        ? workspace
            .list()
            .flatMap(({ route }) => (isFileWorkRoute(route) ? [] : [siblingWork(document, route)]))
        : works,
    );
  const saves = (works: WorkKey[], by: string | null) =>
    home && (async () => home.read(works, by, await documents(), workspace.settingsOwners(works)));
  return {
    members,
    read: (works: WorkKey[], by: string | null) => workspace.timeline(works, by, saves(works, by)),
    step(request: WorkStepRequest, writer: Writer) {
      const works = members(request);
      return workspace.step(
        works,
        writer,
        request.direction,
        request.expected,
        saves(works, workAuthor(writer.caller)?.key ?? null),
        home && ((ref) => home.step(request.direction, ref, writer)),
      );
    },
  };
}

const workTimelineDeps = (members: readonly WorkKey[], document?: WorkKey) => {
  return [
    feedDep.shell,
    ...members.map((work) => feedDep.work(workKey(work))),
    ...members.flatMap((work) => (work.binding === "file" ? [feedDep.ofFile(work.file)] : [])),
    ...(document?.binding === "document"
      ? [feedDep.document(document.target), feedDep.receipts(document.target)]
      : []),
    ...settingOwnerNames().flatMap((owner) =>
      (["user", "firm", "project"] as const).map((tier) => feedDep.settings(tier, owner)),
    ),
  ];
};
export const workTimelineRead = (runtime: DesktopReadRuntime) =>
  defineRead({
    key: workTimeline.key,
    input: timelineInput,
    output: workTimelineSchema,
    run: Effect.fn("Work.timeline")(function* (args) {
      const timeline = runtime.timeline;
      const members = timeline?.members(args) ?? [];
      yield* recordFeedDeps(workTimelineDeps(members, args.document));
      if (!timeline)
        return { rows: [], undo: null, redo: null, refusal: { undo: null, redo: null } };
      const base = yield* readPromise(() => timeline.read(members, args.by));
      const documents = new Set<string>([
        ...(args.document?.binding === "document" ? [args.document.target] : []),
        ...members.flatMap((key) => (key.binding === "document" ? [key.target] : [])),
      ]);
      const runs =
        documents.size && runtime.runsForDocuments
          ? yield* readPromise(() => runtime.runsForDocuments!(documents))
          : [];
      if (!runs.length) return base;
      const seen = new Set(base.rows.flatMap((row) => (row.kind === "receipt" ? [row.id] : [])));
      const runRows = runs
        .filter((r) => !seen.has(r.runId))
        .map((r) => ({
          kind: "receipt" as const,
          id: r.runId,
          work: null,
          label: r.member ?? `${r.language}:${r.mode}`,
          by: "unknown" as const,
          state: r.status,
          at: r.startedAt,
        }));
      if (!runRows.length) return base;
      const rowAt = (row: (typeof base.rows)[number]) =>
        typeof row.at === "number" ? row.at : Date.parse(row.at) || 0;
      return {
        ...base,
        rows: [...base.rows, ...runRows].sort((a, b) => rowAt(a) - rowAt(b)),
      };
    }),
  });
export const withTimelineCaller = (name: string, args: unknown, caller: Caller): unknown =>
  name === workTimeline.key
    ? { ...workTimeline.input.strip().parse(args), by: workAuthor(caller)?.key ?? null }
    : args;
