import { z } from "zod";
import {
  documentKeySchema,
  sameOpenFence,
  type DocumentActTarget,
  type DocumentKey,
  type executionTargetSchema,
  workKeySchema,
  NATIVE_BODY_VERSION_HEADER,
} from "@pe/host-contracts/agent";
import type { HostOperationKey } from "@pe/host-contracts/operation-types";
import type { RanOn } from "@pe/host-contracts/agent/value";
import {
  declaredDep,
  leaf,
  nativeArgs,
  nativeRead,
  type InputPort,
  RefusedPartition,
} from "@pe/host-internal/reads/evaluator";
import { workBinding } from "@pe/host-internal/reads/work";
import type { RouteWorkspace, WorkReadContext } from "@pe/runtime";
import {
  projectShellTimeline,
  shellTimelineInput,
  shellTimelineLogFact,
  type PeaSessionPort,
} from "./shell-timeline.ts";
import type { HostFacts } from "../host-facts.ts";
import { workTimelineInput } from "./work-timeline.ts";
import type { HostMarks } from "../document-marks.ts";
import type { WorkInputRunner } from "../work-inputs.ts";
import type { InputConsumption } from "@pe/host-internal/input-occurrence";
import { BridgeError } from "@pe/host-internal/bridge";
import type { ReadingDemand } from "@pe/host-internal/native-read";
import type { LanePort } from "./door.ts";

export interface ReadSources {
  inputs?: { consumption: InputConsumption; run: WorkInputRunner; work: WorkReadContext };
  /** The Work of `route` for an open document: the asker names its own route. */
  workKey: (target: DocumentKey, route: string) => Promise<z.output<typeof workKeySchema>>;
  resource: (request: unknown) => Promise<unknown>;
  file: (name: string, args: unknown) => Promise<unknown>;
  call: (
    key: string,
    request: unknown,
    target: z.output<typeof executionTargetSchema>,
    version: string | undefined,
    role: "acquire" | "validate" | "join" | "beyond" | "none",
    /** The read's own lifetime (evaluator.ts): the native call stops when the read's last subscriber released. */
    signal?: AbortSignal,
    demand?: ReadingDemand,
    label?: string,
    /** Told the exact document opening the native reply confirmed it ran on. */
    opened?: (act: DocumentActTarget) => void,
  ) => Promise<Response>;
}
export function inputPort(options: {
  source: ReadSources;
  workspace: RouteWorkspace;
  marks: HostMarks;
  run: WorkInputRunner;
  evaluation: string;
  origin: () => RanOn;
  revision: InputPort["revision"];
  leaves?: import("../command-registry.ts").HostReadModule["leaves"];
  /** Absent on a lane with no action journal: the Timeline is then refused, never built without receipts. */
  shellLog?: HostFacts;
  peaSessions?: PeaSessionPort;
  timeline?: ReturnType<typeof import("./work-timeline.ts").hostTimeline>;
}): LanePort {
  // The one opening an attempt's native inputs confirmed; null once two disagree. Each attempt
  // holds its own: a raced run's opening, or its late reply, never reaches the run that answers.
  type Attempt = { opening: DocumentActTarget | null | undefined };
  let attempt: Attempt = { opening: undefined };
  const openedIn = (held: Attempt) => (act: DocumentActTarget) => {
    const { opening } = held;
    held.opening =
      opening === undefined || (opening?.key === act.key && sameOpenFence(opening.fence, act.fence))
        ? act
        : null;
  };
  const port: LanePort = {
    evaluation: options.evaluation,
    attempt: () => {
      attempt = { opening: undefined };
    },
    get origin() {
      const lane = options.origin();
      return lane.kind === "live" && attempt.opening
        ? { ...lane, document: attempt.opening }
        : lane;
    },
    revision: options.revision,
    async take(name, raw, context, signal, demand, label) {
      const source = options.source;
      const custom = options.leaves?.[name];
      if (custom)
        return custom(raw, {
          ...port,
          take: async (key: string, args: unknown) =>
            context
              ? context.read(leaf(key, z.unknown(), z.unknown(), declaredDep(key)), args)
              : port.take(key, args),
        });
      if (name === "resource") return source.resource(raw);
      if (name.startsWith("local:")) return source.file(name, raw);
      if (name.startsWith("file:")) return source.file(name.slice(5), raw);
      if (name.startsWith("home:")) return source.file(name.slice(5), raw);
      if (name === "document-mark") {
        await options.marks.settled?.();
        return options.run(options.marks.snapshot(documentKeySchema.parse(raw)));
      }
      if (name === "work-scope") {
        const { route, target } = workBinding.input.parse(raw);
        const ref =
          target &&
          (typeof target === "string" ? target : target.kind === "document" ? target.key : null);
        return ref ? source.workKey(ref, route) : null;
      }
      if (name === shellTimelineInput.name) {
        if (!options.shellLog) throw Error("The Timeline needs the host log");
        const { document } = shellTimelineInput.input.parse(raw);
        const { entries } = options.shellLog.read(0, (entry) => shellTimelineLogFact(entry));
        // Work can move to another key. Follow recorded moves to find the retained acks,
        // then filter by their original event scope in the projection.
        const keys = new Set([document]);
        for (const { event } of entries) {
          if (
            event.kind === "document-lifecycle" &&
            event.action === "document-moved" &&
            event.next &&
            keys.has(event.document)
          )
            keys.add(event.next);
        }
        const history = await Promise.all(
          [...keys].map((key) => options.workspace.documentWorkHistory(key)),
        );
        return projectShellTimeline(document, history.flat(), entries, options.peaSessions?.read());
      }
      if (name === "work-timeline") {
        if (!options.timeline) throw Error("The Timeline needs the host's action journal");
        const { works, by, document } = workTimelineInput.input.parse(raw);
        return options.timeline.read(works, by, document);
      }
      if (name === "work") {
        const { owner, scope } = z.object({ owner: z.string(), scope: workKeySchema }).parse(raw);
        // Pure evaluator compositions inspect Work without a recording owner.
        return source.inputs
          ? options.workspace.view(scope, owner, source.inputs.work)
          : options.workspace.viewUncaptured(scope, owner);
      }
      if (name === "native") {
        const args = nativeArgs.parse(raw);
        // The port is the boundary: a hand-built native leaf meets the same catalog Read check.
        nativeRead(args.key as HostOperationKey);
        let response: Response;
        try {
          response = await source.call(
            args.key,
            args.request,
            args.target,
            args.version,
            args.role ?? "none",
            signal,
            demand,
            label,
            openedIn(attempt),
          );
        } catch (error) {
          if (error instanceof BridgeError && error.outcome === "refused")
            throw new RefusedPartition(error.message);
          throw error;
        }
        if (!response.ok) throw Error(await response.text());
        return {
          body: await response.json(),
          version: response.headers.get(NATIVE_BODY_VERSION_HEADER),
        };
      }
      throw Error(`Unknown input leaf '${name}'`);
    },
  };
  return port;
}
