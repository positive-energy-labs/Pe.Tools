import {
  actionStatusSchema,
  authorSchema,
  isFileWorkRoute,
  refuse,
  siblingWork,
  WORK_TIMELINE_READ,
  workKey,
  workStepRequestSchema,
  workTimelineArgsSchema,
  workTimelineSchema,
  type ActionStatus,
  type Caller,
  type StepRef,
  type WorkAuthor,
  type WorkKey,
  type WorkTimeline,
} from "@pe/host-contracts/agent";
import type { Writer } from "@pe/host-core/identity";
import { z } from "zod";

import { settingOwners } from "@pe/product-catalog/contracts";

import { feedDep } from "@pe/host-contracts/agent/feed";
import { FINDINGS_OWNER } from "@pe/host-contracts/agent/slots";
import type { ActionJournal, RequestIdentity } from "@pe/host-core";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import {
  mergeTimeline,
  sameStep,
  type RouteWorkspace,
  type TimelinePart,
  type TimelineReceipts,
} from "@pe/runtime";
import { Effect } from "effect";
import type { DocumentRow } from "../session-inventory.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { readPromise } from "./read-promise.ts";

type WorkStepRequest = z.infer<typeof workStepRequestSchema>;

export interface TimelineSource {
  read(
    works: readonly WorkKey[],
    by: WorkAuthor,
    documents: readonly DocumentRow[],
    settingsOwners: readonly string[],
  ): Promise<TimelinePart> | TimelinePart;
  step(direction: "undo" | "redo", expected: StepRef, caller: Caller): Promise<unknown>;
}
const sources = new Set<TimelineSource>();
export function registerTimelineSource(source: TimelineSource): () => void {
  sources.add(source);
  return () => void sources.delete(source);
}

const timelineMembers = (works: readonly WorkKey[]): WorkKey[] => {
  const bound = works.find((key) => key.binding === "document");
  const members = works.filter((key) => key.route !== FINDINGS_OWNER);
  return bound ? [...members, siblingWork(bound, FINDINGS_OWNER)] : members;
};
const documentRoutes = new Set<string>();
const headMembers = (document: WorkKey, routes: Iterable<string>): WorkKey[] =>
  [...routes].flatMap((route) => (isFileWorkRoute(route) ? [] : [siblingWork(document, route)]));

export const timelineReceipts = (
  journal: Pick<ActionJournal["Service"], "read">,
): Effect.Effect<ActionStatus[], never, RequestIdentity> =>
  Effect.map(journal.read({}), (rows) => rows.map((row) => actionStatusSchema.parse(row)));

export function hostTimeline(
  workspace: RouteWorkspace,
  source: TimelineReceipts,
  documents: () => Promise<readonly DocumentRow[]> = async () => [],
) {
  for (const { route } of workspace.list()) if (!isFileWorkRoute(route)) documentRoutes.add(route);
  const membersOf = (works: readonly WorkKey[], document?: WorkKey) =>
    timelineMembers(
      document
        ? headMembers(
            document,
            workspace.list().map(({ route }) => route),
          )
        : works,
    );
  const receiptsNow: TimelineReceipts = source;
  const parts = async (
    works: readonly WorkKey[],
    by: WorkAuthor,
    receipts: readonly ActionStatus[],
  ) =>
    documents().then((docs) =>
      Promise.all([
        workspace.timeline(works, by, receipts),
        ...[...sources].map((source) =>
          source.read(works, by, docs, workspace.settingsOwners(works)),
        ),
      ]),
    );
  return {
    async read(
      works: readonly WorkKey[],
      by: WorkAuthor,
      document?: WorkKey,
    ): Promise<WorkTimeline> {
      const members = membersOf(works, document);
      return mergeTimeline(await parts(members, by, await receiptsNow())).timeline;
    },
    async step(
      request: WorkStepRequest,
      caller: Caller,
      by: WorkAuthor,
      writer: Writer,
    ): Promise<unknown> {
      const members = membersOf(request.works, request.document);
      const receipts = await receiptsNow();
      const next = mergeTimeline(await parts(members, by, receipts))[request.direction];
      if (!next)
        return refuse("refused", `Nothing to ${request.direction}`, "Re-read the Timeline.");
      if (!sameStep(next.candidate.ref, request.expected))
        return refuse(
          "refused",
          `The Timeline changed: ${request.direction} would now take "${next.candidate.ref.label}"`,
          "Re-read the Timeline.",
          "stale_revision",
        );
      if (next.candidate.refusal)
        return refuse("refused", next.candidate.refusal, "Re-read the Timeline.");
      return next.source === 0
        ? workspace.step(members, writer, request.direction, request.expected, receiptsNow)
        : [...sources][next.source - 1]!.step(request.direction, request.expected, caller);
    },
  };
}

const timelineInput = workTimelineArgsSchema.extend({ by: authorSchema });
const workTimelineDeps = (
  { works, document }: Pick<z.output<typeof timelineInput>, "works" | "document">,
  routes: Iterable<string> = documentRoutes,
) => {
  const members = timelineMembers(
    document?.binding === "document" ? headMembers(document, routes) : works,
  );
  return [
    feedDep.shell,
    ...members.map((work) => feedDep.work(workKey(work))),
    ...members.flatMap((work) => (work.binding === "file" ? [feedDep.ofFile(work.file)] : [])),
    ...(document?.binding === "document"
      ? [feedDep.document(document.target), feedDep.receipts(document.target)]
      : []),
    ...Object.keys(settingOwners).flatMap((owner) =>
      (["user", "firm", "project"] as const).map((tier) => feedDep.settings(tier, owner)),
    ),
  ];
};
export const workTimelineRead = (runtime: DesktopReadRuntime) =>
  defineRead({
    key: WORK_TIMELINE_READ,
    input: timelineInput,
    output: workTimelineSchema,
    run: Effect.fn("Work.timeline")(function* (args) {
      yield* recordFeedDeps(workTimelineDeps(args));
      if (!runtime.workspace || !runtime.journal)
        return { rows: [], undo: null, redo: null, refusal: { undo: null, redo: null } };
      const receipts = yield* timelineReceipts(runtime.journal);
      const timeline = hostTimeline(runtime.workspace, async () => receipts, runtime.openDocuments);
      return yield* readPromise(() => timeline.read(args.works, args.by ?? "human", args.document));
    }),
  });
export const withTimelineCaller = (name: string, args: unknown, by: WorkAuthor | null): unknown =>
  name === WORK_TIMELINE_READ
    ? { ...workTimelineArgsSchema.strip().parse(args), by: by ?? "human" }
    : args;
