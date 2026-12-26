import {
  PARAMETER_VALUES_ROUTE,
  parameterValuesDocSchema,
  parameterValuesWork,
  type CellTarget,
  type CellWrite,
  type DocumentKey,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { handle, type CommandHandle } from "@pe/host-contracts/agent/handle";
import { putBackWords, type Written, type WrittenCell } from "@pe/host-contracts/put-back";
import type { GridCellEdit } from "@pe/ui/grid";
import type { Outcome } from "@pe/ui/write";
import { PutBack } from "@pe/web-kernel/put-back";
import { parameterValueKind } from "./cell-words";
import { useCommand } from "./use-command";
import type { WorkDoor } from "./use-work";

type Observed = WrittenCell["was"];
type PutBackRow = { putBack: boolean; reason?: string | null; current?: Observed | null };
export interface ParameterPlan {
  readonly writes?: readonly {
    uniqueId?: string;
    parameter: string;
    value: unknown;
    unit?: string;
    clear?: boolean;
  }[];
  readonly before?: readonly Observed[];
  readonly types?:
    | readonly {
        uniqueId: string;
        name?: string | null;
        affectedCount?: number | null;
        uncounted?: string | null;
      }[]
    | null;
}

export const parameterValuesWorkSpec = (restoreLabel: string) =>
  ({
    route: PARAMETER_VALUES_ROUTE,
    schema: parameterValuesDocSchema,
    restoreLabel,
    bind: (_page: unknown, doc: DocumentKey | null) => (doc ? parameterValuesWork(doc) : null),
  }) as const;

export const parameterWrite = (
  target: CellTarget,
  edit: GridCellEdit,
  observed?: Observed,
): CellWrite => {
  const obs = target.at === "parameter" && observed ? { observed } : {};
  if (edit.intent === "drop-draft") return { target, drop: true };
  return edit.intent === "clear"
    ? { target, clear: true, ...obs }
    : { target, text: edit.value, ...obs };
};

export function formatParameterValue(value: unknown, du?: Observed["displayUnit"] | null): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.display === "string") return o.display;
    if (typeof o.value === "string") {
      if (typeof o.unit !== "string") return o.value;
      if (du?.typeId === o.unit && (du.symbol || du.label))
        return `${o.value} ${du.symbol || du.label}`;
    }
  }
  return value === undefined ? "" : parameterValueKind.display(value);
}

export function WorkPutBack<V extends WrittenCell = WrittenCell>(p: {
  work: WorkDoor;
  target: ExecutionTarget | null;
  readOnly?: string | null;
  empty: string;
  typeReach: string;
  written?: CommandHandle;
  putBack?: CommandHandle;
  parse?: (raw: unknown) => readonly Written<V>[];
  formatOutcome?: (value: V, result: unknown) => Outcome;
  onDone?: () => void;
}) {
  const cmd = useCommand();
  if (!p.target || p.readOnly) return null;
  const target = p.target;
  const route = p.work.key?.route ?? PARAMETER_VALUES_ROUTE;
  return (
    <PutBack<V>
      empty={p.empty}
      reach={({ wrote }) => (wrote.scope === "type" ? p.typeReach : null)}
      list={async () => {
        const out = await cmd.run(p.written ?? handle("sheet.written"), target);
        if (out.kind !== "done")
          throw Error(out.kind === "failed" ? out.error : "This tab stopped waiting");
        return p.parse
          ? p.parse(out.result)
          : ((out.result as { values?: Written<V>[] }).values ?? []);
      }}
      putBack={async ({ receipt, value }): Promise<Outcome> => {
        const { uniqueId, parameterId } = value.wrote;
        const targetCell = { at: "cell" as const, product: route, cell: "putBack" };
        const staged = await p.work.edit(
          [{ target: targetCell, value: { values: [{ receipt, uniqueId, parameterId }] } }],
          "Put back",
        );
        if (!staged.ok) return { kind: "error", text: staged.error };
        const planned = await cmd.plan(p.putBack ?? handle("sheet.put-back"), target, {
          work: { key: p.work.key, revision: staged.revision },
        });
        const out = planned.kind === "done" ? await cmd.apply() : planned;
        p.onDone?.();
        if (out.kind !== "done")
          return out.kind === "failed"
            ? { kind: "refused", text: out.error }
            : { kind: "advisory", text: "Still running. Open this list again to check." };
        if (p.formatOutcome) return p.formatOutcome(value, out.result);
        const res = out.result as { value?: { values?: PutBackRow[] }; values?: PutBackRow[] };
        const ans = (res.value?.values ?? res.values)?.[0];
        return ans
          ? { kind: ans.putBack ? "ok" : "refused", text: putBackWords(value, ans) }
          : { kind: "ok", text: "Put back." };
      }}
    />
  );
}
