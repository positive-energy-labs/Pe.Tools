import type { Basis } from "./basis.ts";
import type { ObligationEvent } from "./obligation.ts";
import type {
  DocumentLineageEvent,
  ShellAct,
  ShellActRefusal,
  ShellActResult,
  ShellDispatchFence,
  ShellTransfer,
  ShellVector,
} from "@pe/agent-contracts";

export type ShellLineageOutcome =
  | { readonly kind: "commit" }
  | { readonly kind: "abort"; readonly reason: "move" | "unpublished" };

type ReadingMark = { readonly basis: Basis; readonly kind: "success" | "failure" };

export type AdmissionTraceMark = {
  readonly documents: readonly number[];
  readonly entries: readonly {
    readonly token: number;
    readonly pin: number;
    readonly key: number;
    readonly fields: readonly (readonly [number, number])[];
  }[];
  readonly cursor: number;
  readonly request: {
    readonly pin: number;
    readonly fields: readonly (readonly [number, number])[];
  } | null;
  readonly target: number;
  readonly phase: "idle" | "loading" | "ready";
  readonly visible: readonly (readonly [number, number])[];
  readonly parks: readonly (readonly [number, readonly (readonly [number, number])[]])[];
};

type RuntimeTraceInput =
  | {
      readonly kind: "kernel-frame";
      readonly action: "publish";
      readonly id: number;
      readonly version: number;
    }
  | {
      readonly kind: "kernel-frame";
      readonly action: "dispatch";
      readonly id: number;
      readonly version: number;
      readonly accepted: boolean;
    }
  | {
      readonly kind: "shell-commit";
      readonly transfer: ShellTransfer;
      readonly bases: ShellVector;
      readonly lineage: readonly DocumentLineageEvent[];
    }
  | {
      readonly kind: "shell-delivery";
      readonly subscriber: number;
      readonly transfer: ShellTransfer;
    }
  | {
      readonly kind: "shell-act";
      readonly act: ShellAct;
      readonly before: ShellVector;
      readonly result: ShellActResult;
    }
  | {
      readonly kind: "shell-dispatch";
      readonly fence: ShellDispatchFence;
      readonly bases: ShellVector;
      readonly outcome: ShellActRefusal | { readonly kind: "dispatched" };
    }
  /** shell-state.ts applyingLineage: a Save As store move began, then committed or aborted. */
  | { readonly kind: "shell-lineage"; readonly applying: true }
  | {
      readonly kind: "shell-lineage";
      readonly applying: false;
      readonly outcome: ShellLineageOutcome;
    }
  /** One Save As record committed for these routes, then each route replayed (WorkCommit.tla). */
  | { readonly kind: "work-move"; readonly phase: "commit"; readonly routes: readonly string[] }
  | { readonly kind: "work-move"; readonly phase: "replay"; readonly route: string }
  | { readonly kind: "work-move"; readonly phase: "drained" }
  /** A command's declared retirement ran, from its own attempt or from recovery's stored data. */
  | {
      readonly kind: "work-retire";
      readonly via: "attempt" | "recovery";
      readonly paths: number;
      readonly retired: number;
    }
  | { readonly kind: "basis"; readonly incoming: ReadingMark; readonly current: ReadingMark }
  | {
      readonly kind: "transition-admission";
      readonly action: string;
      readonly before: AdmissionTraceMark;
      readonly after: AdmissionTraceMark;
    }
  | {
      readonly kind: "obligation";
      readonly signal: ObligationEvent;
      readonly terminal: "pending" | Exclude<ObligationEvent, "opened" | "waiting">;
      readonly emitted: boolean;
    }
  | {
      readonly kind: "contribution-lease";
      readonly action:
        | "acquire"
        | "complete-load"
        | "attach"
        | "detach"
        | "publish"
        | "retire"
        | "teardown"
        | "finish-unload";
      readonly contribution: number;
      readonly generation: number;
    };

export type RuntimeTraceEvent = RuntimeTraceInput & { readonly source: number };
export type RuntimeTraceSink = (event: RuntimeTraceEvent) => void;

let sink: { readonly observe: RuntimeTraceSink } | undefined;
const ids = new WeakMap<object, number>();
let nextId = 0;

/** Install a synchronous observation sink. Restore nested captures in reverse order. */
export function setRuntimeTraceSink(next: RuntimeTraceSink): () => void {
  const previous = sink;
  const binding = { observe: next };
  sink = binding;
  return () => {
    if (sink === binding) sink = previous;
  };
}

function traceId(identity: object): number {
  let id = ids.get(identity);
  if (id === undefined) {
    id = ++nextId;
    ids.set(identity, id);
  }
  return id;
}

/** Capture only structural evidence. Payloads and error messages stay with the caller. */
export function emitRuntimeTrace(
  source: object,
  event: (id: (identity: object) => number) => RuntimeTraceInput,
): void {
  if (!sink) return;
  try {
    sink.observe({ ...event(traceId), source: traceId(source) });
  } catch {
    // A diagnostic sink has no authority over settlement or delivery.
  }
}
