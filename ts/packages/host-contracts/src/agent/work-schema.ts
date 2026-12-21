import { z } from "zod";
import { draftCellSchema } from "./draft.ts";
import { schemaOf, type Domain, type SchemaDomain, type DomainValue } from "./slots/domain.ts";
import { subjectRefCodeSchema } from "./subject-code.ts";

/** How a cell is keyed: one for the whole Work, one per free name, or one per subject. */
export type CellKey = "route" | "name" | "subject";

/** Unexported, so only cell() makes a cell. */
const made: unique symbol = Symbol("declared");

/**
 * One staged value family, with its ADR 0032 value domain; the schema follows from `schemaOf`. The
 * cell list builds the Work schema, and no cell names a home: a command's `writes` does.
 */
export type Cell<D extends SchemaDomain = Domain, K extends CellKey = CellKey> = {
  readonly [made]: "cell";
  readonly domain: D;
  readonly per: K;
  readonly label?: string;
  readonly default?: DomainValue<D>;
  readonly deletable?: true;
  readonly record?: SubjectRecord;
};
type CellOptions<D extends SchemaDomain, K extends CellKey> = Pick<
  Cell<D, K>,
  "label" | "default"
> & {
  deletable?: K extends "route" ? never : true;
  record?: K extends "route" ? never : SubjectRecord;
};
/** Bind the permitted domains once. The sheet supplies typed native option lookups. */
export function cellFor<Allowed extends SchemaDomain = Domain>() {
  function cell<
    const D extends Allowed,
    const K extends CellKey,
    const Options extends CellOptions<D, K> = {},
  >(domain: D, per: K, draw?: Options): Cell<D, K> & Options;
  function cell(
    domain: SchemaDomain,
    per: CellKey,
    draw: CellOptions<SchemaDomain, CellKey> = {},
  ): Cell<SchemaDomain> {
    return { ...draw, [made]: "cell", domain, per };
  }
  return cell;
}
type Cells = Readonly<Record<string, Cell<SchemaDomain>>>;
const single = <S extends z.ZodType>(schema: S) => draftCellSchema(schema).default({});
export type SubjectRecord = <S extends z.ZodType>(value: S) => z.ZodRecord<z.ZodType<string>, S>;
const subjectRecord = <S extends z.ZodType>(value: S) => z.record(subjectRefCodeSchema, value);
const byName = <S extends z.ZodType>(schema: S) => z.record(z.string(), schema);
const keyed = <S extends z.ZodType>(schema: S, record: SubjectRecord) =>
  record(draftCellSchema(schema)).default({});
const deletableKeyed = <S extends z.ZodType>(schema: S, record: SubjectRecord) =>
  record(draftCellSchema(schema, { deletable: true })).default({});
type Schema<C extends Cell<SchemaDomain>> = z.ZodType<DomainValue<C["domain"]>>;
export type WorkShape<C extends Cells> = {
  -readonly [K in keyof C]: C[K]["per"] extends "route"
    ? ReturnType<typeof single<Schema<C[K]>>>
    : C[K]["deletable"] extends true
      ? ReturnType<typeof deletableKeyed<Schema<C[K]>>>
      : ReturnType<typeof keyed<Schema<C[K]>>>;
};
// `Object.entries` keeps no key types, so these two overloads state what the cell list builds.
export function workSchema<C extends Cells>(
  cells: C,
  subjectRecord?: SubjectRecord,
): z.ZodObject<WorkShape<C>, z.core.$strict>;
export function workSchema(cells: Cells, record: SubjectRecord = subjectRecord) {
  return z.strictObject(
    Object.fromEntries(
      Object.entries(cells).map(([name, { domain, per, deletable, record: custom }]) => {
        const schema = schemaOf(domain);
        const row = custom ?? (per === "subject" ? record : byName);
        return [
          name,
          per === "route"
            ? single(schema)
            : deletable
              ? deletableKeyed(schema, row)
              : keyed(schema, row),
        ];
      }),
    ),
  );
}
