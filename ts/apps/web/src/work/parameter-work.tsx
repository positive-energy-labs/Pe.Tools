import {
  PARAMETER_VALUES_ROUTE,
  parameterValuesDocSchema,
  parameterValuesWork,
  type ParameterValuesDoc,
  type DocumentKey,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { handle, type CommandHandle } from "@pe/host-contracts/agent/handle";
import { type Written, type WrittenCell } from "@pe/host-contracts/put-back";
import { restored, useParameterTable, type ParameterGrid } from "@pe/ui/parameters";
import type { Outcome } from "@pe/ui/write";
import { PutBack } from "@pe/web-kernel/put-back";
import { said, ReviewedCommandButton } from "./command-button";
import { useCommand } from "./use-command";
import type { WorkSurface } from "./work-route";
import type { BoundWorkHandle, WorkDoor } from "./use-work";

export const parameterValuesWorkSpec = (restoreLabel: string) =>
  ({
    route: PARAMETER_VALUES_ROUTE,
    schema: parameterValuesDocSchema,
    restoreLabel,
    bind: (_page: unknown, doc: DocumentKey | null) => (doc ? parameterValuesWork(doc) : null),
  }) as const;

export function useParameterWork<R>(
  work: BoundWorkHandle<ParameterValuesDoc>,
  s: Pick<
    WorkSurface<"families" | "schedules">,
    "place" | "readOnly" | "writeRefusal" | "onWorkOutcome"
  >,
  grid: ParameterGrid<R>,
  name: `--pe.${string}`,
  onDone?: () => void,
  mixed?: { settings: unknown; row: string; refusal: string | null },
) {
  const table = useParameterTable(work, grid, s.onWorkOutcome, s.readOnly);
  const actions = { work, target: s.place.target, onDone };
  const verbs = [
    <ReviewedCommandButton
      key="write"
      name={name}
      command={handle("sheet.apply")}
      label="Write to Revit"
      {...actions}
      refusal={s.writeRefusal ?? mixed?.refusal ?? table.refusal}
      prepare={async () => ({ targets: table.targets, settings: mixed?.settings })}
      present={(plan) => {
        const preview = table.present(plan);
        if (mixed?.row) preview.rows.push(mixed.row);
        return preview;
      }}
    />,
    <WorkPutBack key="put-back" {...actions} readOnly={s.readOnly} empty="No written values." />,
  ];
  return { ...table, verbs };
}

export function WorkPutBack<V extends WrittenCell = WrittenCell>(p: {
  work: WorkDoor;
  target: ExecutionTarget | null;
  readOnly?: string | null;
  empty: string;
  typeReach?: string;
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
      typeReach={p.typeReach}
      list={async () => {
        const out = await cmd.run(p.written ?? handle("sheet.written"), target);
        if (out.kind !== "done")
          throw Error(out.kind === "failed" ? out.error : "This tab stopped waiting");
        return p.parse
          ? p.parse(out.result)
          : ((out.result as { values?: Written<V>[] }).values ?? []);
      }}
      plan={async ([row]) => {
        const { receipt, value } = row!;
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
        if (planned.kind !== "done") return { ...said(planned), kind: "refused" };
        const confirm = async () => {
          const out = await cmd.apply();
          p.onDone?.();
          if (out.kind !== "done") return said(out);
          return p.formatOutcome?.(value, out.result) ?? restored([row!], out.result, out.targets);
        };
        return p.putBack ? confirm() : confirm;
      }}
    />
  );
}
