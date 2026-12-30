import { Refused, type HeavyReadCache } from "@pe/host-core";
import { sha256Hex } from "@pe/host-core";
import { cacheKey, jsonCacheCodec } from "@pe/host-core/cache";
import { RhvacError, RhvacRunner, type RhvacRequest } from "@pe/host-core/contributions";
import { Effect, Option } from "effect";
import { z } from "zod";

const row = z.record(z.string(), z.unknown());
const table = z.object({ rows: z.array(row) });
const optionalTable = table.default({ rows: [] });
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const tables = z.object({
  Room: table,
  System: optionalTable,
  Results: optionalTable,
  OutdoorDesign: optionalTable,
  Project: optionalTable,
  Client: optionalTable,
});
const rhvacFile = z.object({ sha256, tables });
export type RhvacRow = z.output<typeof row>;
export type RhvacFile = z.output<typeof rhvacFile>;

const inspected = z.object({
  schemaVersion: z.literal(1),
  source: z.object({ sha256 }),
  tables,
});
const undecoded = (value: unknown) =>
  typeof value === "object" && value !== null && "binary" in value;

export function sealRhvacFile(raw: unknown): RhvacFile {
  const file = inspected.parse(raw);
  const readable = ({ rows }: z.output<typeof table>) => ({
    rows: rows.map((cells) =>
      Object.fromEntries(Object.entries(cells).filter(([, value]) => !undecoded(value))),
    ),
  });
  return {
    sha256: file.source.sha256,
    tables: {
      Room: readable(file.tables.Room),
      System: readable(file.tables.System),
      Results: readable(file.tables.Results),
      OutdoorDesign: readable(file.tables.OutdoorDesign),
      Project: readable(file.tables.Project),
      Client: readable(file.tables.Client),
    },
  };
}

export const statusForRhvacError = (code: RhvacError["code"]): number => {
  switch (code) {
    case "unavailable":
      return 501;
    case "invalid":
      return 400;
    case "not-found":
      return 404;
    case "timeout":
      return 504;
    case "failed":
      return 500;
  }
};

export const runRhvac = <T>(request: RhvacRequest): Effect.Effect<T, Refused, RhvacRunner> =>
  Effect.gen(function* () {
    const runner = yield* RhvacRunner;
    return (yield* runner.run(request).pipe(
      Effect.mapError(
        (error) =>
          new Refused({
            next: { kind: "again" },
            problem: `rhvac.${error.code}`,
            status: statusForRhvacError(error.code),
            message: error.message,
          }),
      ),
    )) as T;
  });

const codec = jsonCacheCodec<RhvacFile>((raw) => rhvacFile.parse(raw));
const shape = sha256Hex(JSON.stringify(z.toJSONSchema(rhvacFile)));
const extraction = (hash: string) => cacheKey("rhvac-file", `shape:${shape}`, hash);

export const readRhvacCopy = Effect.fn("Loads.readRhvacCopy")(function* (
  hash: string,
  fileName: string,
  at: Effect.Effect<string, Refused>,
  cache?: HeavyReadCache["Service"],
) {
  const held = cache ? yield* cache.get(extraction(hash), codec) : Option.none();
  if (Option.isSome(held)) return held.value.value;
  const raw = yield* runRhvac<unknown>({ op: "inspect", input: { path: yield* at } });
  const file = yield* Effect.try({
    try: () => sealRhvacFile(raw),
    catch: (error) =>
      new Refused({
        next: { kind: "again" },
        problem: "rhvac.unreadable",
        status: 422,
        message: `${fileName} does not hold a readable load report: ${String(error)}`,
      }),
  });
  if (cache) yield* cache.put(extraction(file.sha256), codec, file);
  return file;
});

export const readRhvacFile = (path: string, cache?: HeavyReadCache["Service"]) =>
  Effect.flatMap(runRhvac<string>({ op: "hash", input: { path } }), (hash) =>
    readRhvacCopy(hash, rhvacFileName(path), Effect.succeed(path), cache),
  );

export const rhvacFileName = (path: string) => path.split(/[\\/]/).at(-1)!;
