import {
  canonicalRouteInput,
  documentRefSchema,
  workKey,
  workKeySchema,
  shellTimelineArgsSchema,
  type HostLogEntry,
} from "@pe/agent-contracts";
import type { ClockStamp, RouteWorkspace } from "@pe/runtime";
import type { HostMarks } from "../document-marks.ts";
import { workInput } from "@pe/host-internal/reads/evaluator";
import type { Publications } from "./publications.ts";
import { shellTimelineLogFact } from "./shell-timeline.ts";
import { settingsFile } from "@pe/host-internal/read-graph";

const machineInput = canonicalRouteInput({ kind: "machine" });
const readsMachine = (name: string, args: unknown) =>
  name === "resource" && canonicalRouteInput(args) === machineInput;

export function readInvalidations(
  workspace: RouteWorkspace,
  marks: HostMarks,
  recorded: boolean,
  publications: Publications,
  subscribeFiles?: (changed: (name: string) => void) => () => void,
  /** Action receipts: a landed Revit write moves the Timeline's barrier without a Work event. */
  subscribeReceipts?: (changed: () => void) => () => void,
  /** The Machine's InputClock (machine.ts `publish`): typed stamps, never parsed output. */
  subscribeMachine?: (stamped: (clock: ClockStamp) => void) => () => void,
  subscribeShellLog?: (changed: (entry: HostLogEntry) => void) => () => void,
  /** A Pea run started, ended or moved between documents. */
  subscribePeaSessions?: (changed: () => void) => () => void,
) {
  // Keep at most 4096 recently read inputs. A reintroduced key gets a fresh basis.
  const revisions = new Map<string, number>();
  let clock = 0;
  const changed = (matches: (name: string, args: unknown) => boolean) => {
    for (const key of revisions.keys()) {
      const [name, args] = JSON.parse(key);
      if (matches(name, args)) revisions.set(key, ++clock);
    }
    publications.invalidate((trace) => matches(trace.name, trace.args));
  };
  // One persisted Work has many spellings: `from` is carry-over provenance and the address may be
  // spelled differently. Dependency identity is `workKey()`, the same identity the Work feed uses (D36).
  // Every traced and written scope is already a decoded WorkKey, so a malformed one is a bug: throw.
  const identity = (scope: unknown) => workKey(workKeySchema.parse(scope));
  const workMatches = (args: unknown, owner: string, scope: unknown) => {
    const input = workInput.input.safeParse(args);
    return (
      input.success && input.data.owner === owner && identity(input.data.scope) === identity(scope)
    );
  };
  const stopShellLog = subscribeShellLog?.((entry) => {
    if (!shellTimelineLogFact(entry)) return;
    changed(
      (name, args) =>
        name === "shell-timeline" &&
        shellTimelineLogFact(entry, shellTimelineArgsSchema.parse(args).document),
    );
  });
  const stopPeaSessions = subscribePeaSessions?.(() =>
    changed((name) => name === "shell-timeline"),
  );
  let stopWork = () => {},
    stopMarks = () => {},
    stopMachine = () => {};
  let watchingWork = false,
    watchingMarks = false,
    watchingMachine = false;
  const seenMarks = new Map<string, string>();
  const observeMarks = () => {
    if (recorded) return;
    for (const [key, previous] of seenMarks) {
      const ref = JSON.parse(key),
        next = canonicalRouteInput([
          marks.observedSince,
          marks.changedAt(ref),
          marks.generation?.(ref),
        ]);
      if (next !== previous) {
        seenMarks.set(key, next);
        changed((name, args) => name === "document-mark" && canonicalRouteInput(args) === key);
      }
    }
  };
  const readRevision = (name: string, args: unknown) => {
    if (
      (name === "work" || name === "work-timeline" || name === "shell-timeline") &&
      !watchingWork
    ) {
      watchingWork = true;
      // ponytail: any Work write moves every Timeline input; match its Works if that proves noisy.
      const stopWrites = workspace.subscribeUncaptured((event) =>
        changed(
          (name, args) =>
            name === "work-timeline" ||
            name === "shell-timeline" ||
            (name === "work" && workMatches(args, event.route, event.scope)),
        ),
      );
      const stopReceipts = recorded
        ? undefined
        : subscribeReceipts?.(() => changed((name) => name === "work-timeline"));
      stopWork = () => {
        stopWrites();
        stopReceipts?.();
      };
    }
    if (readsMachine(name, args) && !recorded && subscribeMachine && !watchingMachine) {
      watchingMachine = true;
      let seen: ClockStamp | undefined;
      stopMachine = subscribeMachine((clock) => {
        const last = seen;
        seen = clock;
        if (!last) return;
        if (clock.revision !== last.revision) changed(readsMachine);
        // A read refused because the Machine raced it is already stale. A later sample gives it
        // another chance even when that sample confirms the same session state.
        if (clock.sample !== last.sample)
          publications.sampled((trace) => readsMachine(trace.name, trace.args));
      });
    }
    if (name === "document-mark" && !recorded && !watchingMarks) {
      watchingMarks = true;
      stopMarks = marks.subscribe(observeMarks);
    }
    const key = canonicalRouteInput([name, args]);
    const revision = revisions.get(key) ?? ++clock;
    revisions.delete(key);
    revisions.set(key, revision);
    if (name === "document-mark" && !recorded) {
      const ref = documentRefSchema.parse(args),
        key = canonicalRouteInput(ref);
      if (!seenMarks.has(key))
        seenMarks.set(
          key,
          canonicalRouteInput([marks.observedSince, marks.changedAt(ref), marks.generation?.(ref)]),
        );
    }
    if (revisions.size > 4096) {
      const { done, value: evicted } = revisions.keys().next();
      if (done) return revision;
      const [name, args] = JSON.parse(evicted);
      revisions.delete(evicted);
      if (name === "document-mark") seenMarks.delete(canonicalRouteInput(args));
      publications.invalidate((trace) => canonicalRouteInput([trace.name, trace.args]) === evicted);
    }
    return revision;
  };
  const stopFiles = recorded
    ? undefined
    : subscribeFiles?.((name) =>
        changed(
          (input) =>
            input === `file:${name}` ||
            (`file:${name}` === settingsFile.name && input === "work-timeline"),
        ),
      );
  return {
    revision: readRevision,
    close: () => {
      stopFiles?.();
      stopWork();
      stopShellLog?.();
      stopPeaSessions?.();
      stopMarks();
      stopMachine();
      revisions.clear();
      seenMarks.clear();
    },
  };
}
