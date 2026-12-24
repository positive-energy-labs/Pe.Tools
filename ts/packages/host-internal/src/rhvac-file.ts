import { Refused, type HeavyReadCache } from "@pe/host-core";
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
            problem: `rhvac.${error.code}`,
            status: statusForRhvacError(error.code),
            message: error.message,
          }),
      ),
    )) as T;
  });

const codec = jsonCacheCodec<RhvacFile>((raw) => rhvacFile.parse(raw));
const extraction = (hash: string) => cacheKey("rhvac-file", "sha256", hash);

export const readRhvacFile = Effect.fn("Loads.readRhvacFile")(function* (
  path: string,
  cache?: HeavyReadCache["Service"],
) {
  const hash = yield* runRhvac<string>({ op: "hash", input: { path } });
  const held = cache ? yield* cache.get(extraction(hash), codec) : Option.none();
  if (Option.isSome(held)) return held.value.value;
  const raw = yield* runRhvac<unknown>({ op: "inspect", input: { path } });
  const file = yield* Effect.try({
    try: () => sealRhvacFile(raw),
    catch: (error) =>
      new Refused({
        problem: "rhvac.unreadable",
        status: 422,
        message: `${rhvacFileName(path)} does not hold a readable load report: ${String(error)}`,
      }),
  });
  if (cache) yield* cache.put(extraction(file.sha256), codec, file);
  return file;
});

export const rhvacFileName = (path: string) => path.split(/[\\/]/).at(-1)!;
