import type { ReactNode } from "react";
import type {
  ExecutionTarget,
  Immutable,
  Many,
  Present,
  ReadingState,
  RouteStatePatch,
  SubjectRefCode,
} from "@pe/agent-contracts";
import { subjectOf } from "@pe/agent-contracts/subject-ref";
import type { CellHandle } from "@pe/kit/lang/cell";
import type { PlanHandle } from "@pe/kit/lang/write-action";

/** Reason text for a refused/stale reading state. */
export const reasonOf = (reading: ReadingState<unknown>): string =>
  "reason" in reading && reading.reason ? reading.reason : "Unavailable";

/** Extract present value from a ReadingState, if any. */
export const valueOf = <T>(reading: ReadingState<T>): Immutable<T> | undefined =>
  "value" in reading ? reading.value : undefined;

/** Extract refusal/stale reason from a ReadingState, or null. */
export const refusalOf = (reading: ReadingState<unknown>): string | null =>
  reading.state === "refused" || reading.state === "stale"
    ? (reading.reason ?? "Unavailable")
    : null;

/** Unpack subject names from a Many<SubjectRefCode> field. */
export function namesOf(value: Many<SubjectRefCode>): string[] | "all" {
  if (value.kind === "all") return "all";
  return value.ids.map((code) => {
    const { key } = subjectOf(code);
    return Array.isArray(key) ? key.join(":") : String(key);
  });
}

export type FocusItem = { readonly kind: "focus"; readonly id: string };

export type WorkPatchError = { readonly code?: string; readonly message: string } | null;

export interface ProductDrawContext<
  TPage extends Record<string, unknown>,
  TValue,
  TWork = never,
  TEdit = never,
> {
  readonly page: {
    readonly read: () => Immutable<TPage>;
    readonly pose: (patch: Partial<Immutable<TPage>>) => void;
    readonly query: (patch: Partial<Immutable<TPage>>) => void;
    readonly select: (items: readonly FocusItem[]) => void;
    readonly subject?: (value: unknown) => void;
  };
  readonly selection: {
    readonly read: () => readonly FocusItem[];
    readonly set: (items: readonly FocusItem[]) => void;
    readonly toggle?: (item: FocusItem) => void;
    readonly clear?: () => void;
  };
  readonly target: ExecutionTarget | null;
  readonly value: Present<TValue>;
  readonly read: <
    R extends {
      readonly output: import("zod").ZodType<{ readonly value?: { readonly data: any } | null }>;
    },
  >(
    handle: R,
  ) => ReadingState<NonNullable<import("zod").output<R["output"]>["value"]>["data"]>;
  readonly cells: {
    readonly doc: Immutable<TWork> | null;
    readonly state: ReadingState<TWork>;
    readonly basis?: { readonly workRevision: number } | null;
    readonly owner?: () => { readonly route: string; readonly label: string };
    readonly at: (path: readonly [string, ...string[]]) => CellHandle;
    readonly patch: (
      patches: readonly RouteStatePatch[],
      history?: unknown,
    ) => Promise<WorkPatchError>;
    readonly edit: (input: TEdit, history?: unknown) => Promise<WorkPatchError>;
    readonly label: (input: TEdit, verb: string) => string;
  };
  readonly verb?: (id: string) =>
    | PlanHandle
    | {
        readonly run: (input?: unknown) => Promise<unknown>;
        readonly pending?: boolean;
        readonly refusal?: string | null;
      };
  readonly refresh: () => void;
  readonly absent: (state: ReadingState<unknown>) => ReactNode;
}
