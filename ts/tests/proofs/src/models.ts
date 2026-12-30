import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { ProofError, type Scope } from "./outcome.ts";
import { checkout } from "./prepare.ts";

const catalogSchema = z.object({
  models: z.array(
    z.object({
      key: z.string(),
      path: z.object({ value: z.string().nullable() }),
      revitYear: z.object({ value: z.coerce.number().nullable() }),
      openSeconds: z.object({ value: z.object({ median: z.number() }).nullish() }).optional(),
    }),
  ),
});

function catalogFile() {
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim();
  const fixtures = process.env.PE_PRIVATE_FIXTURES ?? join(dirname(common), ".private", "fixtures");
  return join(fixtures, "models", "catalog.json");
}

export function listModels(file = catalogFile()) {
  if (!existsSync(file)) return [];
  return catalogSchema.parse(JSON.parse(readFileSync(file, "utf8"))).models.flatMap((model) =>
    model.path.value && existsSync(model.path.value)
      ? [
          {
            alias: model.key,
            path: model.path.value,
            year: model.revitYear.value,
            opens: model.openSeconds?.value ? `${model.openSeconds.value.median} s` : "unknown",
          },
        ]
      : [],
  );
}

const shown = (models: ReturnType<typeof listModels>) =>
  models.length
    ? models
        .map(({ alias, year, opens }) => `  ${alias}  Revit ${year}  opens in ${opens}`)
        .join("\n")
    : "  none (set PE_PRIVATE_FIXTURES to the folder that holds models/catalog.json)";

async function sha256(path: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

export async function sourceModel(
  { model, year }: { model: string; year: number },
  scope: Pick<Scope, "cleanup">,
  file?: string,
) {
  const refuse = (message: string) => new ProofError("infrastructure-error", message);
  const models = listModels(file);
  const known = models.find(({ alias }) => alias === model);
  const path = known?.path ?? resolve(model);
  if (!existsSync(path))
    throw refuse(`No model ${model} on this machine. It has:\n${shown(models)}`);
  if (known?.year && known.year !== year)
    throw refuse(`${model} was saved in Revit ${known.year}; this proof asks for Revit ${year}.`);
  const before = await sha256(path);
  scope.cleanup(`the source of ${model} is unchanged`, async () => {
    if (!existsSync(path)) throw Error("it is gone");
    if ((await sha256(path)) !== before) throw Error("its bytes changed");
  });
  return { path, sha256: before };
}

if (import.meta.main) console.log(shown(listModels()));
