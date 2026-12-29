import { z } from "zod";
import { hostOpCatalog } from "../../generated/host-catalog.generated.ts";
import { authorSchema, type Author } from "./author.ts";
import { previewWords, type WorkPath } from "./command.ts";
import { draftCellSchema } from "./draft.ts";
import {
  parameterLinkProfileSchema,
  parameterLinksDocumentSchema,
  type ParameterLinkProfile,
  type ParameterLinksDocument,
} from "./parameter-links.ts";
import type { ActionReadingKey } from "./reading.ts";
import { workWriteCommands } from "./write-intent.ts";

interface CatalogTouch {
  path: WorkPath;
  before: unknown;
  after: unknown;
  by: Author;
}
export interface CatalogWork<S extends z.ZodType = z.ZodType, B = unknown> {
  owner: string;
  op: string;
  schema: S;
  base: {
    op: string;
    input(doc: z.infer<S>): unknown;
    project(response: unknown, doc: z.infer<S>): B;
  };
  mutation: Record<string, "replace" | "patch">;
  derive(doc: z.infer<S>, base: B): { request: unknown; touched: readonly CatalogTouch[] };
}

export class CatalogWorkRefused extends Error {}

const slot = z.string().regex(/^(text|number):(0|[1-9]\d{0,2})$/);
const rowKey = z.string().min(1);
const dataTablesWorkSchema = z.strictObject({
  name: draftCellSchema(z.string().min(1)).default({}),
  columns: z.record(slot, draftCellSchema(z.string().min(1), { deletable: true })).default({}),
  rows: z.record(rowKey, z.record(slot, draftCellSchema(z.string().nullable()))).default({}),
});
type DataTablesWork = z.infer<typeof dataTablesWorkSchema>;
type DataTableBase = {
  name: string;
  columns: Record<string, string>;
  rows: Record<string, Record<string, string | null>>;
} | null;

const tableName = (doc: DataTablesWork) => {
  const name = doc.name.edit?.value;
  if (!name) throw new CatalogWorkRefused("Stage the table name");
  return name;
};
const slotOrder = (key: string) =>
  [key.startsWith("text") ? 0 : 1, Number(key.split(":")[1])] as const;

function deriveDataTable(doc: DataTablesWork, base: DataTableBase) {
  const name = tableName(doc);
  const touched: CatalogTouch[] = [];
  const by = (edit: { by?: Author } | null | undefined) => authorSchema.parse(edit?.by);
  if (doc.name.edit)
    touched.push({
      path: ["name"],
      before: base?.name ?? null,
      after: name,
      by: by(doc.name.edit as StagedEdit),
    });
  const columns: Record<string, string> = { ...base?.columns };
  for (const [key, cell] of Object.entries(doc.columns)) {
    const edit = cell.edit as StagedEdit;
    if (!edit) continue;
    const before = base?.columns[key] ?? null;
    if (edit.delete && before == null)
      throw new CatalogWorkRefused(`Column ${key} is not stored; nothing to delete`);
    if (edit.delete) delete columns[key];
    else columns[key] = edit.value as string;
    touched.push({
      path: ["columns", key],
      before,
      after: edit.delete ? null : edit.value,
      by: by(edit),
    });
  }
  const order = Object.keys(columns).sort(
    (a, b) => slotOrder(a)[0] - slotOrder(b)[0] || slotOrder(a)[1] - slotOrder(b)[1],
  );
  for (const kind of ["text", "number"])
    order
      .filter((k) => k.startsWith(kind))
      .forEach((k, n) => {
        if (k !== `${kind}:${n}`)
          throw new CatalogWorkRefused(
            `${kind}:${n} would be empty: the engine binds ${kind} columns by ordinal, so ${k} would move onto another parameter`,
          );
      });
  if (!order.length) throw new CatalogWorkRefused("A data table needs at least one column");
  const rows = Object.entries(doc.rows).flatMap(([key, cells]) => {
    const staged = Object.entries(cells).filter(([, cell]) => cell.edit);
    if (!staged.length) return [];
    for (const [slotKey, cell] of staged) {
      if (!(slotKey in columns))
        throw new CatalogWorkRefused(`Row ${key}: ${slotKey} is not a column of ${name}`);
      touched.push({
        path: ["rows", key, slotKey],
        before: base?.rows[key]?.[slotKey] ?? null,
        after: (cell.edit as StagedEdit)!.value ?? null,
        by: by(cell.edit as StagedEdit),
      });
    }
    const values = order.map((k) => {
      const edit = cells[k]?.edit as StagedEdit;
      return edit ? ((edit.value as string | null) ?? null) : (base?.rows[key]?.[k] ?? null);
    });
    return [{ key, values }];
  });
  if (!touched.some((t) => t.path[0] !== "name") && base)
    throw new CatalogWorkRefused(`Stage a column or cell of ${name} first`);
  const kindOf = (k: string) => (k.startsWith("text") ? "Text" : "Number");
  return {
    request: {
      table: { name, columns: order.map((k) => ({ heading: columns[k]!, kind: kindOf(k) })), rows },
    },
    touched,
  };
}

function projectDataTable(response: unknown): DataTableBase {
  type Native = {
    tables: {
      name: string;
      columns: { heading: string; kind: string; slot: number }[];
      rows: { key: string; values: (string | null)[] }[];
    }[];
  };
  const { tables } = response as Native;
  if (tables.length > 1)
    throw new CatalogWorkRefused(
      "The data-table read matched multiple tables; choose an unambiguous name",
    );
  const table = tables[0];
  if (!table) return null;
  const keys = table.columns.map((c) => `${c.kind.toLowerCase()}:${c.slot}`);
  return {
    name: table.name,
    columns: Object.fromEntries(table.columns.map((c, i) => [keys[i], c.heading])),
    rows: Object.fromEntries(
      table.rows.map((r) => [
        r.key,
        Object.fromEntries(keys.map((k, i) => [k, r.values[i] ?? null])),
      ]),
    ),
  };
}

type StagedEdit = { value?: unknown; delete?: true; by?: Author } | null | undefined;
export function mergeParameterProfile(
  doc: ParameterLinksDocument,
  stored: ParameterLinkProfile | null,
) {
  const touched: CatalogTouch[] = [];
  const merged = (["definitions", "assignments"] as const).map((kind) => {
    const byId = new Map<string, { id: string }>(
      (stored?.[kind] ?? []).map((entry) => [entry.id, entry]),
    );
    for (const [id, cell] of Object.entries(doc[kind])) {
      const edit = cell.edit as StagedEdit;
      if (!edit) continue;
      const before = byId.get(id) ?? null;
      if (edit.delete && !before)
        throw new CatalogWorkRefused(`${kind} ${id} is not stored; nothing to delete`);
      const after = edit.delete ? null : { ...(edit.value as object), id };
      if (after) byId.set(id, after);
      else byId.delete(id);
      touched.push({ path: [kind, id], before, after, by: authorSchema.parse(edit.by) });
    }
    return [kind, [...byId.values()]] as const;
  });
  if (!touched.length)
    throw new CatalogWorkRefused("Stage a parameter-link definition or assignment first");
  const profile = parameterLinkProfileSchema.safeParse({
    formatVersion: stored?.formatVersion ?? 1,
    ...Object.fromEntries(merged),
  });
  if (!profile.success)
    throw new CatalogWorkRefused(
      `The merged profile is invalid: ${profile.error.issues[0]?.message}`,
    );
  return { request: { profile: profile.data, reconcile: true }, touched };
}

export const catalogWorks = {
  "data-tables": {
    owner: "data-tables",
    op: "data-table.apply",
    schema: dataTablesWorkSchema,
    base: {
      op: "revit.detail.data-tables",
      input: (doc) => ({ names: [tableName(doc)] }),
      project: projectDataTable,
    },
    mutation: { name: "replace", columns: "replace", rows: "patch" },
    derive: deriveDataTable,
  } satisfies CatalogWork<typeof dataTablesWorkSchema, DataTableBase>,
  "parameter-links": {
    owner: "parameter-links",
    op: "revit.apply.parameter-links",
    schema: parameterLinksDocumentSchema,
    base: {
      op: "revit.detail.parameter-links",
      input: () => ({ includeEvaluation: false }),
      project: (response) =>
        parameterLinkProfileSchema.nullish().parse((response as { profile?: unknown }).profile) ??
        null,
    },
    mutation: { definitions: "replace", assignments: "replace" },
    derive: mergeParameterProfile,
  } satisfies CatalogWork<typeof parameterLinksDocumentSchema, ParameterLinkProfile | null>,
};
type Owner = keyof typeof catalogWorks;

export const native = (op: string) => {
  const entry = hostOpCatalog.find((candidate) => candidate.key === op);
  if (!entry) throw Error(`catalog Work names unknown native op ${op}`);
  return entry;
};

function catalogWorkCommand<const K extends string>(
  owner: Owner,
  key: K,
  dirties: readonly ActionReadingKey[],
  words: { title: string; finds: readonly string[] },
) {
  const work: Pick<CatalogWork, "op" | "schema" | "base"> = catalogWorks[owner];
  const leaf = native(work.op);
  const definition = {
    ...words,
    says: leaf.description,
    native: [work.base.op, work.op],
    needs: "project-document",
    effect: "command",
    dirties,
    input: z.object({}),
  } as const;
  return workWriteCommands(owner, key, definition, {
    derive: (doc) => ({ doc: work.schema.parse(doc) }),
    preview: {
      key: `${key}.plan`,
      definition: {
        ...definition,
        native: [work.base.op],
        ...previewWords(words),
        says: `Plan, nothing committed: ${definition.says}`,
      },
    },
  });
}

export const catalogWorkCommands = {
  ...catalogWorkCommand("data-tables", "data-table.apply", ["schedules"], {
    title: "Write a note table onto a sheet",
    finds: [
      "note table",
      "data table",
      "table on a sheet",
      "key schedule",
      "general notes table",
      "custom table",
      "editable table",
      "notes table",
      "general notes",
      "missing from the sheet",
    ],
  }),
  ...catalogWorkCommand("parameter-links", "parameter-links.apply", ["parameter-links"], {
    title: "Save parameter links and update what they drive",
    finds: [
      "link parameters",
      "drive one parameter from another",
      "formula between parameters",
      "keep parameters in sync",
      "apply parameter links",
    ],
  }),
};
