import { useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";
import { z as schema } from "zod";
import { authorLabel, type Author, type DocumentKey } from "@pe/host-contracts/agent";
import type { podProductSchema } from "@pe/host-contracts/agent/reads/pods";
import { decode, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { useMention } from "@pe/web-kernel/attention";
import {
  Grid,
  gridRefusalOf,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Empty } from "@pe/ui/write";
import { workCell } from "#/work/cell-handle";
import { Choices, stageGridEdits } from "#/work/sheet";
import { TimelineButtons } from "#/work/situation-band";
import { useWork } from "#/work/use-work";
import { useWorkTimeline } from "#/work/use-timeline";

type Product = NonNullable<z.output<typeof podProductSchema>>;
type Cell = Product["cells"][string];
type Drafts = Record<string, { edit?: { value?: unknown; by?: Author } }>;
interface Row {
  readonly id: string;
  readonly label: string;
  readonly read: Readonly<Record<string, string>>;
}
type Column = GridColumn<Row> & { readonly cell?: Cell; readonly name?: string };

const anyWork = schema.record(schema.string(), schema.unknown());
const textOf = (value: unknown) =>
  value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
const elementCells = (declared: Product) =>
  Object.entries(declared.cells).filter(([, { per }]) => per === "subject");
export const hasGrid = (declared: Product) =>
  elementCells(declared).length > 0 && Object.keys(declared.publishes).length > 0;

function rowsOf(declared: Product, doc: Record<string, unknown> | undefined): Row[] {
  const rows = new Map<string, { id: string; label: string; read: Record<string, string> }>();
  const at = (id: string, label: string) =>
    rows.get(id) ?? rows.set(id, { id, label, read: {} }).get(id)!;
  for (const [name, { answer }] of Object.entries(declared.publishes))
    if (answer?.ok)
      for (const { subject, label, values } of answer.rows)
        for (const [field, { value }] of Object.entries(values))
          at(subject, label).read[`${name}/${field}`] = textOf(value);
  for (const [name] of elementCells(declared))
    for (const [subject, draft] of Object.entries((doc?.[name] ?? {}) as Drafts))
      if (draft.edit) {
        const ref = decode(subject);
        at(subject, ref.ok ? String(ref.value.key) : subject);
      }
  return [...rows.values()];
}

export function PodGrid({
  pod,
  target,
  declared,
  pane,
}: {
  pod: string;
  target: DocumentKey;
  declared: Product;
  pane: (actions: ReactNode, body: ReactNode) => ReactNode;
}): ReactNode {
  const mention = useMention();
  const work = useWork({ target }, { route: pod, schema: anyWork });
  const works = useMemo(() => (work.key ? [work.key] : []), [work.key]);
  const { owner } = useWorkTimeline({ works, document: target, route: pod, work });
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const columns: Column[] = [
    { key: "label", label: "element", width: 168, editable: false, pinned: true },
    ...Object.entries(declared.publishes).flatMap(([name, { fields }]) =>
      Object.entries(fields).map(([field, { label = field, unit }]) => ({
        key: `${name}/${field}`,
        label,
        unit,
        width: 112,
        editable: false,
      })),
    ),
    ...elementCells(declared).map(([name, cell]) => ({
      key: `cell:${name}`,
      label: cell.label,
      unit: cell.unit,
      width: 128,
      name,
      cell,
    })),
  ];
  const rows = rowsOf(declared, work.doc);
  const silent = Object.values(declared.publishes).flatMap(({ answer }) =>
    answer?.ok === false ? [answer.reason] : [],
  );
  const modelChanged = Object.values(declared.publishes).some(
    ({ answer }) => answer?.ok && answer.modelChanged,
  );
  const choicesOf = ({ choices = [] }: Cell) =>
    choices.map((value) => ({ key: textOf(value), value, label: String(value) }));

  const cellOf = (row: Row, column: Column): GridCellData => {
    const { cell, name } = column;
    if (!cell || !name)
      return { value: column.key === "label" ? row.label : (row.read[column.key] ?? "") };
    const edit = (work.doc?.[name] as Drafts | undefined)?.[row.id]?.edit;
    const lock =
      work.error ??
      (work.doc === undefined
        ? "Reading Work…"
        : cell.kind === "value" || cell.kind === "object"
          ? "This value has several parts. Change it on the Page"
          : null);
    const choices = choicesOf(cell);
    return {
      value: textOf(edit?.value),
      stagedBy: edit?.by,
      editable: !lock,
      hint: lock ?? (edit?.by && `Chosen by ${authorLabel[edit.by]}`),
      pick: choices.length
        ? (choose) => <Choices label={cell.label} choices={choices} choose={choose} />
        : undefined,
    };
  };
  const commit = async (edits: readonly GridCellEdit[]) => {
    const sent = edits.flatMap((edit) => {
      const column = columns.find(({ key }) => key === edit.columnKey);
      if (!column?.cell || !column.name) return [];
      const target = workCell(pod, [column.name, edit.rowId]);
      const choice = choicesOf(column.cell).find(({ key }) => key === edit.value);
      return [
        { edit, write: choice ? { target, value: choice.value } : { target, text: edit.value } },
      ];
    });
    if (!sent.length) return;
    const [first] = sent;
    const label =
      sent.length > 1
        ? `Edit ${sent.length} cells`
        : `Edit ${columns.find(({ key }) => key === first!.edit.columnKey)!.label}`;
    setRefusal(gridRefusalOf(await stageGridEdits(work, sent, label)));
  };

  return pane(
    <TimelineButtons owner={owner} />,
    <>
      {silent.map((reason) => (
        <p key={reason} role="status" className="px-2 py-1 text-ink-2">
          {reason}
        </p>
      ))}
      {rows.length ? (
        <Grid<Row>
          ariaLabel="Pod values"
          className="w-full"
          height="100%"
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getCell={cellOf}
          onCommit={commit}
          refusal={refusal}
          rowAttrs={(row) => ({
            "data-subject": undefined,
            ...mention(subjectRefCodeSchema.safeParse(row.id).data),
          })}
        />
      ) : silent.length ? null : (
        <Empty story="scope" exit="Choose elements on the Page">
          The Page lists no elements
        </Empty>
      )}
      {modelChanged && (
        <p role="status" className="px-2 py-1 text-ink-2">
          The model changed after the Page read these values. They may be old.
        </p>
      )}
    </>,
  );
}
