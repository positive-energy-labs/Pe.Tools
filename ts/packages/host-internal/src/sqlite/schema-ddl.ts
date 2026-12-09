import { getTableName, SQL, sql } from "drizzle-orm";
import {
  getTableConfig,
  SQLiteBaseInteger,
  SQLiteDialect,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";

const dialect = new SQLiteDialect();
const name = (identifier: string) => dialect.escapeName(identifier);
const names = (columns: readonly { readonly name: string }[]) =>
  columns.map((column) => name(column.name)).join(", ");
const expression = (value: SQL) => dialect.sqlToQuery(value.inlineParams(), "indexes").sql;

const defaultValue = (value: unknown) => {
  if (value instanceof SQL) return `(${expression(value)})`;
  if (typeof value === "string") return dialect.escapeString(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value === null) return "NULL";
  throw Error("Unsupported SQLite column default");
};

/** Generate the baseline DDL from the same tables the queries use. SQLite-specific storage
 * options live here because Drizzle's table builder does not express STRICT or WITHOUT ROWID. */
export function schemaDdl(
  tables: Record<string, SQLiteTable>,
  options: { strict?: boolean; withoutRowId?: readonly SQLiteTable[] } = {},
): string {
  return Object.values(tables)
    .flatMap((table) => {
      const config = getTableConfig(table);
      const columns = config.columns.map((column) =>
        [
          name(column.name),
          column.getSQLType(),
          column.primary && "PRIMARY KEY",
          column instanceof SQLiteBaseInteger && column.autoIncrement && "AUTOINCREMENT",
          column.notNull && "NOT NULL",
          column.isUnique && "UNIQUE",
          column.default !== undefined && `DEFAULT ${defaultValue(column.default)}`,
        ]
          .filter(Boolean)
          .join(" "),
      );
      const constraints = [
        ...config.primaryKeys.map((key) => `PRIMARY KEY (${names(key.columns)})`),
        ...config.uniqueConstraints.map((key) => `UNIQUE (${names(key.columns)})`),
        ...config.foreignKeys.map((key) => {
          const { columns, foreignTable, foreignColumns } = key.reference();
          return (
            `FOREIGN KEY (${names(columns)}) REFERENCES ${name(getTableName(foreignTable))} (${names(foreignColumns)})` +
            (key.onDelete ? ` ON DELETE ${key.onDelete}` : "") +
            (key.onUpdate ? ` ON UPDATE ${key.onUpdate}` : "")
          );
        }),
        ...config.checks.map(
          (check) => `CONSTRAINT ${name(check.name)} CHECK (${expression(check.value)})`,
        ),
      ];
      const flags = [
        options.strict && "STRICT",
        options.withoutRowId?.includes(table) && "WITHOUT ROWID",
      ].filter(Boolean);
      return [
        `CREATE TABLE ${name(config.name)} (\n  ${[...columns, ...constraints].join(",\n  ")}\n)${flags.length ? ` ${flags.join(", ")}` : ""};`,
        ...config.indexes.map(
          ({ config: index }) =>
            `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${name(index.name)} ON ${name(config.name)} (` +
            index.columns
              .map((column) => (column instanceof SQL ? expression(column) : name(column.name)))
              .join(", ") +
            `)${index.where ? ` WHERE ${expression(index.where)}` : ""};`,
        ),
      ];
    })
    .join("\n");
}
