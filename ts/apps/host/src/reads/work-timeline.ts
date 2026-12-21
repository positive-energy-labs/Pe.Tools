import {
  isFileWorkRoute,
  siblingWork,
  WORK_TIMELINE_READ,
  workKey,
  type WorkStepRequest,
  workTimelineArgsSchema,
  workTimelineSchema,
  type Caller,
  type StepRef,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { workAuthor, type Writer } from "@pe/host-core/identity";
import { z } from "zod";

import { settingOwners } from "@pe/product-catalog/contracts";

import { feedDep } from "@pe/host-contracts/agent/feed";
import { FINDINGS_OWNER } from "@pe/host-contracts/agent/slots";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import type { TimelinePart } from "@pe/host-core/journal";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect } from "effect";
import type { DocumentRow } from "../session-inventory.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { readPromise } from "./read-promise.ts";

/**
 * A second source of Timeline rows and steps beside the Work journals (contract K-A5). It answers
 * for the Works of one Place: its rows oldest first, and the caller's next step each way.
 */
export interface TimelineSource {
  read(
    works: readonly WorkKey[],
    by: string | null,
    documents: readonly DocumentRow[],
    settingsOwners: readonly string[],
  ): Promise<TimelinePart> | TimelinePart;
  /** Takes the step the Timeline chose from this source; the result is the door's response. */
  step(direction: "undo" | "redo", expected: StepRef, writer: Writer): Promise<unknown>;
}
/**
 * K-A4: the document's findings Work is a member of every Place bound to a document. The host adds
 * it; a client never sends it.
 */
const timelineMembers = (works: readonly WorkKey[]): WorkKey[] => {
  const bound = works.find((key) => key.binding === "document");
  const members = works.filter((key) => key.route !== FINDINGS_OWNER);
  return bound ? [...members, siblingWork(bound, FINDINGS_OWNER)] : members;
};
const timelineInput = workTimelineArgsSchema.extend({ by: z.string().nullable() });
type Input = z.output<typeof timelineInput>;

/** One host owns its registrations, documents and home source. Read and step expand the
 * same members, including findings, before choosing one candidate across all of them. */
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

/**
 * What a Timeline read consumes (Seam 2): its Works, or every Work at its document head with that
 * document's receipts; each file Work's file; every declared setting owner's tier files, which the
 * home-write source reads (`tiered-settings.ts` `undoRefusal`); and `shell` (every action receipt).
 */
const workTimelineDeps = (members: readonly WorkKey[], document?: WorkKey) => {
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
      const timeline = runtime.timeline;
      const members = timeline?.members(args) ?? [];
      yield* recordFeedDeps(workTimelineDeps(members, args.document));
      if (!timeline)
        return { rows: [], undo: null, redo: null, refusal: { undo: null, redo: null } };
      return yield* readPromise(() => timeline.read(members, args.by));
    }),
  });
export const withTimelineCaller = (name: string, args: unknown, caller: Caller): unknown =>
  name === WORK_TIMELINE_READ
    ? { ...workTimelineArgsSchema.strip().parse(args), by: workAuthor(caller)?.key ?? null }
    : args;
