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

export async function savedYear(path: string): Promise<number | null> {
  const field = Buffer.from("Format: ", "utf16le");
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    const seen = Buffer.concat([tail, chunk as Buffer]);
    for (let at = seen.indexOf(field); at >= 0; at = seen.indexOf(field, at + 2)) {
      const year = seen.subarray(at + field.length, at + field.length + 8).toString("utf16le");
      if (/^20\d\d$/.test(year)) return Number(year);
    }
    tail = seen.subarray(-(field.length + 8));
  }
  return null;
}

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
  const path = /\.rvt$/i.test(model)
    ? resolve(model)
    : models.find(({ alias }) => alias === model)?.path;
  if (!path || !existsSync(path))
    throw refuse(`No model ${model} on this machine. It has:\n${shown(models)}`);
  const saved = await savedYear(path);
  if (saved && saved !== year)
    throw refuse(`${model} was saved in Revit ${saved}; this proof asks for Revit ${year}.`);
  const before = await sha256(path);
  scope.cleanup(`the source of ${model} is unchanged`, async () => {
    if (!existsSync(path)) throw Error("it is gone");
    if ((await sha256(path)) !== before) throw Error("its bytes changed");
  });
  return { path, sha256: before };
}

if (import.meta.main) console.log(shown(listModels()));
