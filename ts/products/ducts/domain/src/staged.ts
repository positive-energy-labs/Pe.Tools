import { workElementId } from "./work-subject.ts";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { fanWriteSegments, type FanWriteCell } from "@pe/ducts-contract/work-cells.neutral";
import type { DuctsApplyInput, DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import type { WorkPath, Immutable } from "@pe/host-contracts/agent/route-types";
import type { FansDocument } from "@pe/ducts-contract/fans/fans";
import type { DuctApplyResult } from "./types.ts";

import { pendingRulings } from "./rulings.ts";
import type { DuctSnapshot } from "./types.ts";

export function fanWriteCells(
  doc: Immutable<FansDocument> | null,
  snapshot: Immutable<Pick<DuctSnapshot, "nodes" | "segments">>,
) {
  const here = new Set(
    [...snapshot.nodes, ...snapshot.segments].map((element) => element.uniqueId),
  );
  return fanWriteSegments.flatMap((segment) =>
    Object.entries(doc?.[segment] ?? {}).flatMap(([id, cell]) => {
      const ref = decode(id);
      return cell.edit != null &&
        ref.ok &&
        ref.value.keyKind === "UniqueId" &&
        here.has(ref.value.key)
        ? [[segment, id] as const]
        : [];
    }),
  );
}

export const APPLY_ROWS = {
  roles: null,
  terminalDrops: ["terminals", "terminal"],
  componentDrops: ["components", "component"],
  flows: ["terminalFlows", "terminal-flow"],
  equipmentFlows: ["equipmentFlows", "equipment-flow"],
} as const satisfies Record<FanWriteCell, readonly [keyof DuctsApplyInput, string] | null>;
export type FanApplyRows = NonNullable<(typeof APPLY_ROWS)[FanWriteCell]>[0];
export const fanApplyRows = fanWriteSegments.flatMap((cell) => {
  const at = APPLY_ROWS[cell];
  return at ? [{ cell, rows: at[0], kind: at[1] }] : [];
});
const isRole = (segment: string) =>
  fanWriteSegments.some((cell) => cell === segment && APPLY_ROWS[cell] === null);

const stagedCells = (doc: DuctsDesign | null) =>
  (
    ["rules", "catalogs", "ruleAssignments", ...fanApplyRows.map(({ cell }) => cell)] as const
  ).flatMap((segment) =>
    Object.entries(doc?.[segment] ?? {}).flatMap(([key, cell]) =>
      cell?.edit ? [{ segment, key, cell }] : [],
    ),
  );

export const pendingCount = (
  doc: DuctsDesign | null,
  store: DuctSnapshot["store"],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
) => stagedCells(doc).length + pendingRulings(doc, store, snapshot).length;

export function appliedCellPaths(
  input: DuctsApplyInput,
  response: DuctApplyResult,
  subjects: Readonly<Record<string, string>>,
  cells: readonly (readonly [string, string])[],
): WorkPath[] {
  if (response.previewOnly) return [];
  const succeeded = response.writes.filter(
    (write) => write.outcome === "written" || write.outcome === "unchanged",
  );
  const has = (kind: string, id: number) =>
    succeeded.some((write) => write.kind === kind && write.id === id);
  const paths: WorkPath[] = [];
  for (const { cell, rows, kind } of fanApplyRows)
    for (const row of input[rows])
      if (has(kind, row.id))
        paths.push(...cells.filter(([s, key]) => s === cell && subjects[key] === String(row.id)));
  for (const [segment, key] of cells) {
    if (!isRole(segment)) continue;
    const ref = decode(key);
    if (
      ref.ok &&
      ref.value.keyKind === "UniqueId" &&
      succeeded.some((write) => write.kind === "role" && write.uniqueId === ref.value.key)
    )
      paths.push([segment, key]);
  }
  return paths;
}

export function scopeApplyRequest(
  request: DuctsApplyInput,
  store: DuctSnapshot["store"],
  cells: readonly (readonly [string, string])[],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
  fittingRules: ReadonlyMap<number, string>,
): DuctsApplyInput {
  const has = (segment: string, key: string | number) =>
    cells.some(
      ([s, k]) => s === segment && (s === "rules" ? k === key : workElementId(snapshot, k) === key),
    );
  const fittings = request.fittings.filter((row) => {
    const rule = fittingRules.get(row.id);
    return rule != null && has("rules", rule);
  });
  const scoped =
    (rows: FanApplyRows) =>
    ({ id }: { id: number }) =>
      fanApplyRows.some((at) => at.rows === rows && has(at.cell, id));
  const sent: Pick<DuctsApplyInput, FanApplyRows> = {
    terminals: request.terminals.filter(scoped("terminals")),
    components: request.components.filter(scoped("components")),
    terminalFlows: request.terminalFlows.filter(scoped("terminalFlows")),
    equipmentFlows: request.equipmentFlows.filter(scoped("equipmentFlows")),
  };
  const uniqueIds = new Map(
    [...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e.uniqueId]),
  );
  const merge = (
    key: "instances" | "terminals" | "terminalFlows" | "equipmentFlows",
    rows: readonly { id: number }[],
  ) => ({
    ...store?.[key],
    ...Object.fromEntries(
      Object.entries(request.store?.[key] ?? {}).filter(([key]) =>
        rows.some(({ id }) => uniqueIds.get(id) === key),
      ),
    ),
  });
  const roleKeys = new Set(
    cells.flatMap(([segment, key]) =>
      isRole(segment) ? [uniqueIds.get(workElementId(snapshot, key))] : [],
    ),
  );
  return {
    ...request,
    fittings,
    ...sent,
    store: {
      version: 3,
      workRevision: store?.workRevision ?? 0,
      appliedAt: request.store?.appliedAt,
      instances: merge("instances", fittings),
      terminals: merge("terminals", [...sent.terminals, ...sent.components]),
      terminalFlows: merge("terminalFlows", sent.terminalFlows),
      equipmentFlows: merge("equipmentFlows", sent.equipmentFlows),
      roles: {
        ...store?.roles,
        ...Object.fromEntries(
          Object.entries(request.store?.roles ?? {}).filter(([id]) => roleKeys.has(id)),
        ),
      },
    },
    storeDeletes: {
      ...request.storeDeletes,
      roles: request.storeDeletes?.roles?.filter((id) => roleKeys.has(id)),
    },
  };
}
