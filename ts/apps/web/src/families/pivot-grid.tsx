import { useMention } from "@pe/web-kernel/attention";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { memo, useMemo, useState, type ReactNode } from "react";
import {
  Grid,
  gridRefusalOf,
  type GridBand,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import {
  commitParamCell,
  paramCell,
  type FamilyCellEdit,
  type ParamColumn,
  type TypeRow,
} from "#/families/matrix-columns";
import type {
  PivotFamily,
  PivotRow,
} from "../../../../packages/host-contracts/src/agent/families-read";
import { revitFamily } from "@pe/web-kernel/revit/element-target";

const WIDTH = { identity: 336, type: 112 } as const;
/** The pinned row-head column's key: no family type can share it, since a type's key is a JSON pair. */
const PARAMETER = "parameter";

export interface TypeGridEdit extends FamilyCellEdit {
  params: ReadonlyMap<string, ParamColumn>;
}

/** A parameter's reading in one line, one press away. */
const Metadata = ({ row }: { row: PivotRow }) => (
  <Popover>
    <PopoverTrigger
      data-control="quiet"
      aria-label={`Metadata for ${row.name}`}
      className="relative"
    >
      metadata
    </PopoverTrigger>
    <PopoverContent aria-label={`Metadata for ${row.name}`} side="bottom" align="start">
      <p>
        {row.kind} · {row.families} families · {row.filled}/{row.present} filled
      </p>
    </PopoverContent>
  </Popover>
);

/**
 * Parameters × family types on `@pe/ui/grid` (ADR 0070 decision 2: one grid). The grid owns the
 * cursor, keys, both-way virtual body, sticky heads and the inline editor; this file says what a
 * column is (a family type under its family's band, beside the pinned parameter head) and hands a
 * committed cell to Families Work.
 */
export const TypeGrid = memo(function TypeGrid({
  rows,
  types,
  families,
  edit,
  landed = null,
  empty,
}: {
  rows: readonly PivotRow[];
  types: readonly TypeRow[];
  families: readonly PivotFamily[];
  edit: TypeGridEdit;
  /** The cell a Work chip located, as a parameter row and a type column (N4). */
  landed?: { row: number; col: number } | null;
  empty?: ReactNode;
}) {
  const mention = useMention();
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const typeAt = useMemo(() => new Map(types.map((type) => [type.key, type])), [types]);
  const columns = useMemo<readonly GridColumn<PivotRow>[]>(
    () => [
      { key: PARAMETER, label: "parameter", width: WIDTH.identity, pinned: true, editable: false },
      ...types.map((type) => ({
        key: type.key,
        label: `${type.familyName} · ${type.typeName}`,
        width: WIDTH.type,
        head: (
          <span
            {...mention(subjectCode({ keyKind: "name", key: [type.familyName, type.typeName] }))}
            data-hint={`${type.familyName} · ${type.typeName}`}
            className="truncate"
          >
            {type.typeName}
          </span>
        ),
      })),
    ],
    [types, mention],
  );
  /** Each family over its run of adjacent type columns; the parameter head is column 0. */
  const bands = useMemo(() => {
    let from = 1;
    return families.flatMap((family): GridBand[] => {
      const count = types.filter((type) => type.familyName === family.name).length;
      from += count;
      return count
        ? [
            {
              key: family.name,
              from: from - count,
              to: from - 1,
              node: (
                <span
                  tabIndex={0}
                  data-hint={`${family.name} · right-click or BX for current placements across all types`}
                  {...revitFamily(family)}
                  className="caps"
                >
                  {family.name}
                </span>
              ),
            },
          ]
        : [];
    });
  }, [families, types]);

  const commit = async (edits: readonly GridCellEdit[]) => {
    // Each cell proposes on its own (its text parses against its own unit); the refusals of one
    // edit are told together, so a paste never keeps only its last one.
    const refused: Omit<GridRefusal, "id">[] = [];
    for (const { rowId, columnKey, value } of edits) {
      const [type, param] = [typeAt.get(columnKey), edit.params.get(rowId)];
      if (!type || !param) continue;
      const reason = await commitParamCell(type, param, value, edit);
      if (reason) refused.push({ rowId, columnKey, text: value, reason });
    }
    setRefusal(
      (was) =>
        gridRefusalOf(refused) ??
        (was && edits.some((e) => e.rowId === was.rowId && e.columnKey === was.columnKey)
          ? null
          : was),
    );
  };
  const landedRow = landed && rows[landed.row];
  const landedType = landed && types[landed.col];

  return (
    // A null scope boundary: the family heads never inherit an outer observation's scope.
    <div className="flex min-h-0 flex-1 flex-col" data-revit-scope="null">
      <Grid
        ariaLabel="parameters × family types"
        className="min-h-0 flex-1"
        headerHeight={26}
        columns={columns}
        bands={bands}
        rows={rows}
        getRowId={(row) => row.key}
        getCell={(row, column) => {
          const type = typeAt.get(column.key);
          const param = edit.params.get(row.key);
          return type && param
            ? paramCell(type, param, edit)
            : { value: row.name, hint: row.key, trail: <Metadata row={row} /> };
        }}
        onCommit={commit}
        refusal={refusal}
        landed={
          landedRow && landedType ? { rowId: landedRow.key, columnKey: landedType.key } : null
        }
        empty={empty}
      />
    </div>
  );
});
