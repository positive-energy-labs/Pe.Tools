/** What the Work has edit for a write, counted from the document alone. */
import { workElementId } from "./work-subject.ts";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { fanWriteSegments, type FanWriteCell } from "@pe/ducts-contract/work-cells.neutral";
import type { DuctsApplyInput, DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import type { WorkPath, Immutable } from "@pe/host-contracts/agent/route-types";
import type { FansDocument } from "@pe/ducts-contract/fans/fans";
import type { DuctApplyResult } from "./types.ts";

import { pendingRulings } from "./rulings.ts";
import type { DuctSnapshot } from "./types.ts";

/**
 * Fan targets are a projection of current edits, never a list frozen when scope was chosen. The walk
 * clips every segment. Required ESP has no Work cell; its native cohort belongs to the write mint.
 */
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

/**
 * How each written Fans cell rides `ducts.apply`: the request rows that carry it and the native write
 * kind that answers them. `tsc` refuses a cell the declared `writes` lands with no entry here. Null is
 * the unit role: it rides the store and a `role` write answers it per UniqueId.
 */
export const APPLY_ROWS = {
  roles: null,
  terminalDrops: ["terminals", "terminal"],
  componentDrops: ["components", "component"],
  flows: ["terminalFlows", "terminal-flow"],
  equipmentFlows: ["equipmentFlows", "equipment-flow"],
} as const satisfies Record<FanWriteCell, readonly [keyof DuctsApplyInput, string] | null>;
export type FanApplyRows = NonNullable<(typeof APPLY_ROWS)[FanWriteCell]>[0];
/** Every written Fans cell that has request rows of its own, with those rows and their write kind. */
export const fanApplyRows = fanWriteSegments.flatMap((cell) => {
  const at = APPLY_ROWS[cell];
  return at ? [{ cell, rows: at[0], kind: at[1] }] : [];
});
const isRole = (segment: string) =>
  fanWriteSegments.some((cell) => cell === segment && APPLY_ROWS[cell] === null);

/**
 * The staged segments the /duct-systems pending count names. A /fans apply writes the Fans Work segments and a
 * scoped rule's fitting coefficients to elements, and roles to the store; `rules` tables and `assumptions`
 * verdicts stay staged in /duct-systems Work until that route's own apply stores them (D9, `rulingsRequest`).
 */
const stagedCells = (doc: DuctsDesign | null) =>
  (
    ["rules", "catalogs", "ruleAssignments", ...fanApplyRows.map(({ cell }) => cell)] as const
  ).flatMap((segment) =>
    Object.entries(doc?.[segment] ?? {}).flatMap(([key, cell]) =>
      cell?.edit ? [{ segment, key, cell }] : [],
    ),
  );

/** How many changes a write would carry: edit cells, and rulings that differ from the store's. */
export const pendingCount = (
  doc: DuctsDesign | null,
  store: DuctSnapshot["store"],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
) => stagedCells(doc).length + pendingRulings(doc, store, snapshot).length;

/** Retire only Fans Work cells whose transmitted native writes succeeded; held and refused cells stay edit. No /duct-systems cell is retired here (D9). */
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

/** Explicit cell scope limits both native writes and the provenance delta sent with them. */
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
  // Typed by the table's rows: a cell given new request rows fails here until those rows are scoped.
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
