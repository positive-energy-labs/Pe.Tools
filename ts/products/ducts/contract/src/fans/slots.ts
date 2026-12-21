import type { z } from "zod";
import { DUCTS_CRITERIA_CELLS } from "../duct-inputs.ts";
import { slotLayer } from "../system-work.ts";
import { ductsSettings, ENGINE_DEFAULT_NO_SHARED_ROOT } from "../product.ts";
import { sheetCells } from "@pe/host-contracts/agent/product";
import { decode, subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import type { Immutable } from "@pe/host-contracts/agent/route-types";
import {
  cellSource,
  type BindingDraw,
  type CellLayer,
  type SheetBinding,
  type SheetSlot,
} from "@pe/host-contracts/agent/slots";
import type { ValueSource } from "@pe/host-contracts/agent/work-value";
import { product, type fansCalcData } from "./product.ts";

export type FansSlotRead = Immutable<z.output<typeof fansCalcData>> | null | undefined;
export type FansSlotSnapshot = Exclude<
  NonNullable<FansSlotRead>["calcSnapshot"],
  { readonly kind: "absent" }
>;
export type FansSlotDriftSegment = "equipmentFlows" | "flows" | "terminalDrops";

export type ReceiptDriftResult = { readonly drift: boolean; readonly note?: string };

export interface FansSlotHelpers {
  readonly receiptDrift?: (
    snapshot: FansSlotSnapshot,
    segment: FansSlotDriftSegment,
    id: number,
  ) => ReceiptDriftResult | null;
  readonly suggestRole?: (node: FansSlotSnapshot["nodes"][number]) => "fan" | "passive";
  readonly rowLabel?: (snapshot: FansSlotSnapshot, id: number, word: string) => string;
}

export const snapshotOf = (read: FansSlotRead): FansSlotSnapshot | null => {
  const s = read?.calcSnapshot;
  return s && !("kind" in s) ? s : null;
};
const inputsOf = (read: FansSlotRead) => read?.calcView.inputs ?? null;
const subjectOf = (snapshot: FansSlotSnapshot | null, id: string | number) => {
  const element =
    snapshot && [...snapshot.nodes, ...snapshot.segments].find((e) => e.id === Number(id));
  return element
    ? subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(element.uniqueId) })
    : null;
};
const idOf = (read: FansSlotRead, row: string | undefined) => {
  const snapshot = snapshotOf(read);
  if (!snapshot || row == null) return null;
  const ref = decode(row);
  if (!ref.ok || ref.value.keyKind !== "UniqueId" || ref.value.source || ref.value.placement)
    return null;
  const element = [...snapshot.nodes, ...snapshot.segments].find(
    (e) => e.uniqueId === ref.value.key,
  );
  return element?.id ?? null;
};
const rowsOf = (read: FansSlotRead, ids: readonly string[]) =>
  ids.flatMap((id) => {
    const s = subjectOf(snapshotOf(read), id);
    return s ? [s] : [];
  });
const units = (read: FansSlotRead) => Object.keys(inputsOf(read)?.units ?? {});
const fanUnit = (read: FansSlotRead) => read?.open?.overview.fan?.unitId ?? null;

/**
 * A resolved input as a model layer under Work, in the cell's shape (`{ inWg }`, a plain cfm). The
 * source is the tier the host served: `project` or `firm` only when that home's file states the
 * value; a criterion no home states is `default`, and says so when the firm home was not found.
 */
const layer = (
  resolved:
    | {
        readonly value: unknown;
        readonly source: ValueSource | "none";
        readonly units?: string | null;
        readonly ref?: string | null;
      }
    | undefined,
  wrap: (v: unknown) => unknown,
  read?: FansSlotRead,
): CellLayer | null => {
  if (!resolved || resolved.value == null || resolved.source === "none") return null;
  const source = cellSource(resolved.source);
  const firm = read?.calcView.firm;
  return {
    value: wrap(resolved.value),
    source,
    ...(resolved.units ? { unit: resolved.units } : {}),
    ...(source === "default" && firm && "refused" in firm
      ? { ref: ENGINE_DEFAULT_NO_SHARED_ROOT }
      : resolved.ref
        ? { ref: resolved.ref }
        : {}),
  };
};

type Cells = typeof product.cells;
/** A per-element cell draws its own rows, label and model: an empty draw is refused, so it cannot render blank. */
export type FanCellDraws = {
  [K in keyof Cells]: Cells[K]["per"] extends "subject"
    ? Required<Pick<BindingDraw<FansSlotRead>, "rows" | "rowLabel" | "model">>
    : BindingDraw<FansSlotRead>;
};

const bindCells = (
  draws: FanCellDraws & Readonly<Record<string, BindingDraw<FansSlotRead>>>,
): Record<string, SheetBinding> =>
  Object.fromEntries(
    Object.entries(sheetCells(product)).map(([name, { domain, home, per, ...cell }]) => {
      if (home.at === "setting" || per === "name")
        throw Error(`Unexpected Fans Work placement for ${name}`);
      const draw = { ...cell, ...draws[name] };
      if (home.at === "parameter" && per !== "subject")
        throw Error(`Parameter ${name} needs an element`);
      return [name, { ...draw, home, per, domain }];
    }),
  );

/** Pure /fans sheet slot; Host and Browser inject domain drift/role/label helpers over one contract. */
export function createFansCalcSlot(helpers: FansSlotHelpers = {}): SheetSlot {
  const nameOf = (read: FansSlotRead, row: string, word: string) => {
    const snapshot = snapshotOf(read),
      id = idOf(read, row);
    return snapshot && id != null && helpers.rowLabel ? helpers.rowLabel(snapshot, id, word) : word;
  };
  const live = (
    read: FansSlotRead,
    segment: FansSlotDriftSegment,
    row: string | undefined,
    resolved: Parameters<typeof layer>[0],
    wrap: (v: unknown) => unknown,
  ): CellLayer | null => {
    const snapshot = snapshotOf(read),
      id = idOf(read, row),
      base = layer(resolved, wrap, read);
    const receipt =
      snapshot && id != null ? (helpers.receiptDrift?.(snapshot, segment, id) ?? null) : null;
    if (!receipt) return base;
    return {
      ...(base ?? { value: null }),
      drift: receipt.drift,
      ...(receipt.note ? { note: receipt.note } : {}),
    };
  };

  return {
    draft: true,
    empty: (read: FansSlotRead) =>
      read && !snapshotOf(read) ? "Open a fan from the roster." : null,
    bindings: {
      // Design friction stays /ducts design data (ducts ledger Q2a), so Fans omits it.
      ...Object.fromEntries(
        Object.entries(ductsSettings)
          .filter(([key]) => key !== "setting.ducts.designFriction")
          .map(([key, b]) => [
            key,
            {
              ...b,
              model: (read: FansSlotRead) => {
                if (b.home.at !== "setting") return null;
                const [, name] = b.home.path;
                if (b.home.path[0] === "parameters") {
                  const snapshot = snapshotOf(read);
                  return slotLayer(snapshot as Parameters<typeof slotLayer>[0], name ?? "");
                }
                const declared = Object.entries(DUCTS_CRITERIA_CELLS).find(
                  ([cell]) => key === `setting.ducts.${cell}`,
                )?.[1];
                const criteria = inputsOf(read)?.criteria;
                const resolved = declared && criteria?.[declared.layer[0]],
                  side = declared?.layer[1];
                return layer(
                  resolved && "supply" in resolved ? (side ? resolved[side] : undefined) : resolved,
                  (v) => v,
                  read,
                );
              },
            },
          ]),
      ),
      ...bindCells({
        writeIntent: {},
        roles: {
          rows: (read: FansSlotRead) =>
            rowsOf(
              read,
              (snapshotOf(read)?.nodes ?? [])
                .filter((n) => n.kind === "equipment")
                .map((n) => String(n.id)),
            ),
          rowLabel: (read, row) => nameOf(read, row, "Unit role"),
          model: (read: FansSlotRead, row) => {
            const id = idOf(read, row),
              resolved = id == null ? undefined : inputsOf(read)?.units[String(id)]?.role;
            if (resolved?.value != null) return layer(resolved, (role) => ({ role }));
            const node = snapshotOf(read)?.nodes.find((n) => n.id === id);
            return node && helpers.suggestRole
              ? { value: { role: helpers.suggestRole(node) }, source: "default" }
              : null;
          },
        },
        equipmentFlows: {
          rows: (read: FansSlotRead) => rowsOf(read, units(read)),
          rowLabel: (read, row) => nameOf(read, row, "Unit airflow"),
          model: (read: FansSlotRead, row) => {
            const id = idOf(read, row),
              node = snapshotOf(read)?.nodes.find((n) => n.id === id);
            const conflict =
              id === fanUnit(read)
                ? read?.open?.inputs?.notes.find((n) => n.kind === "flow-conflict")?.text
                : undefined;
            const base = live(
              read,
              "equipmentFlows",
              row,
              inputsOf(read)?.units[String(id)]?.cfm,
              (v) => v,
            ) ?? { value: null };
            return {
              ...base,
              ...(conflict
                ? {
                    note: [conflict.replace(/^fan \d+: /, "Conflict: "), base.note]
                      .filter(Boolean)
                      .join(". "),
                  }
                : {}),
              ...(node && node.flowParameter === null
                ? {
                    refusal: `${[node.type, node.family].filter(Boolean).join(" / ") || "This fan"} has no ${snapshotOf(read)?.slots.fanFlow ?? "selected airflow"} parameter; add it to the family or map flow to an existing parameter`,
                  }
                : {}),
            };
          },
        },
        ratedEsp: {
          rows: (read: FansSlotRead) => rowsOf(read, units(read)),
          rowLabel: (read, row) => nameOf(read, row, "Unit rated ESP"),
          model: (read: FansSlotRead, row) =>
            layer(inputsOf(read)?.units[String(idOf(read, row))]?.esp, (v) => ({ inWg: v })),
        },
        flows: {
          rows: (read: FansSlotRead) => rowsOf(read, Object.keys(inputsOf(read)?.terminals ?? {})),
          rowLabel: (read, row) => nameOf(read, row, "Terminal airflow"),
          model: (read: FansSlotRead, row) =>
            live(
              read,
              "flows",
              row,
              inputsOf(read)?.terminals[String(idOf(read, row))]?.cfm,
              (v) => v,
            ),
        },
        terminalDrops: {
          rows: (read: FansSlotRead) => rowsOf(read, Object.keys(inputsOf(read)?.terminals ?? {})),
          rowLabel: (read, row) => nameOf(read, row, "Terminal drop"),
          model: (read: FansSlotRead, row) =>
            live(
              read,
              "terminalDrops",
              row,
              inputsOf(read)?.terminals[String(idOf(read, row))]?.drop,
              (v) => ({ inWg: v }),
            ),
        },
        componentDrops: {
          rows: (read: FansSlotRead) => rowsOf(read, Object.keys(inputsOf(read)?.components ?? {})),
          rowLabel: (read, row) => nameOf(read, row, "Part drop"),
          model: (read: FansSlotRead, row) =>
            layer(inputsOf(read)?.components[String(idOf(read, row))]?.drop, (v) => ({
              inWg: v,
            })),
        },
      }),
    },
  };
}

export const fansCalcSlot: SheetSlot = createFansCalcSlot();
