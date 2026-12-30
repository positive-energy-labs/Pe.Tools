import {
  catalogWorks,
  message,
  readingDeclarationSchema,
  readingNameSchema,
  type ReadingDeclaration,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { cell, homeFile, product, type Cell } from "@pe/host-contracts/agent/product";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { domainDataSchema, domainOfData, schemaOf } from "@pe/host-contracts/agent/slots/sheet";
import { tools } from "@pe/product-catalog/actions";
import { builtInSettingOwners } from "@pe/product-catalog/contracts";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { z } from "zod";

const CELL_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const cellSchema = z.strictObject({
  home: z.enum(["setting", "work"]),
  per: z.literal("subject").optional(),
  record: z.literal(true).optional(),
  label: z.string().min(1).optional(),
  default: z.unknown().optional(),
  domain: domainDataSchema,
});
const readingsSchema = z.strictObject({
  publishes: z.record(readingNameSchema, readingDeclarationSchema).optional(),
  consumes: z.array(readingNameSchema).optional(),
});
const why = (error: unknown) =>
  error instanceof z.ZodError
    ? error.issues.map((issue) => [...issue.path, issue.message].join(" ")).join("; ")
    : message(error);

export function podIdTaken(id: string): string | null {
  const held = routeManifest.some(({ key }) => key === id)
    ? "screen"
    : Object.hasOwn(catalogWorks, id) ||
        Object.values(tools).some((tool) => "work" in tool && tool.work?.route === id)
      ? "Work route"
      : builtInSettingOwners.includes(id)
        ? "setting owner"
        : null;
  return held && `Pod id '${id}' is already the built-in ${held} '${id}'. Give the Pod another id.`;
}

const declare = (
  id: string,
  name: string,
  cells: Record<string, Cell>,
  settings: string[],
  readings: z.output<typeof readingsSchema> = {},
) =>
  product({
    ...readings,
    id,
    says: name,
    homes: settings.length
      ? {
          settings: homeFile(
            id,
            undefined,
            Object.fromEntries(settings.map((cell) => [cell, [cell]])),
          ),
        }
      : {},
    cells,
    work: { title: name },
    readings: {},
    commands: {},
    routes: {},
    preflights: [],
    publishTool: false,
  });
export type PodProduct = ReturnType<typeof declare>;

export const podCells = ({ cells, homes }: PodProduct) => {
  const settings: readonly string[] = homes.settings?.settingCells ?? [];
  return Object.fromEntries(
    Object.entries(cells).map(([name, { label = name, recordable }]) => [
      name,
      {
        label,
        kept: settings.includes(name)
          ? ("setting" as const)
          : recordable
            ? ("record" as const)
            : ("work" as const),
      },
    ]),
  );
};

export function podProduct(
  id: string,
  name: string,
  manifest: { readonly cells?: unknown; readonly readings?: unknown },
): { readonly product?: PodProduct; readonly problems: readonly string[] } {
  const problems: string[] = [];
  const cells: Record<string, Cell> = {};
  const settings: string[] = [];
  const declared = manifest.cells ?? {};
  if (typeof declared !== "object" || declared === null || Array.isArray(declared))
    problems.push("cells: an object of named cells");
  else
    for (const [key, value] of Object.entries(declared)) {
      try {
        if (!CELL_NAME.test(key)) throw Error("a cell name is letters and digits");
        const {
          home,
          per,
          record,
          label = key,
          default: fallback,
          domain,
        } = cellSchema.parse(value);
        if (home === "setting" && (per || record))
          throw Error("a setting cell holds one value and cannot be recorded");
        if (record && !per)
          throw Error('a recorded cell is kept per element: add "per": "subject"');
        const drawn = domainOfData(domain);
        if (fallback !== undefined) schemaOf(drawn).parse(fallback);
        cells[key] = {
          ...cell(drawn, per ?? "route", { label, default: fallback as never }),
          ...(record && { recordable: true, label }),
        };
        if (home === "setting") settings.push(key);
      } catch (error) {
        problems.push(`cells.${key}: ${why(error)}`);
      }
    }
  const readings = readingsSchema.safeParse(manifest.readings ?? {});
  if (!readings.success) problems.push(`readings: ${why(readings.error)}`);
  const publishes: Record<ReadingName, ReadingDeclaration> = {};
  for (const [key, declaration] of Object.entries(readings.data?.publishes ?? {})) {
    const problem = !key.startsWith(`${id}.`)
      ? `the name belongs to '${key.split(".")[0]}'. '${id}' publishes names that start with '${id}.'`
      : isAnyOperationKey(key)
        ? "the name is already a Revit operation"
        : null;
    if (problem) problems.push(`readings.publishes.${key}: ${problem}`);
    else publishes[key as ReadingName] = declaration;
  }
  if (!Object.keys(cells).length && !Object.keys(readings.data ?? {}).length) return { problems };
  return { product: declare(id, name, cells, settings, { ...readings.data, publishes }), problems };
}
