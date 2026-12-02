import {
  FORMAT,
  sha256Name,
  readSetIdName,
  takingSchema,
  readSetRecordSchema,
  refuse,
  type RecordingIdentity,
  type RecordingReader,
  type RecordingWriter,
  type Taking,
  type TakingInput,
  type InputReadSetRecord,
  type Outcome,
} from "@pe/host-internal/input-recording";
import { inputIdentity } from "@pe/host-internal/input-occurrence";
import { writeArtifact } from "./page-artifacts.ts";
/**
 * Host input recording (ADR 0031 rules 1, 2 and 5). One bundle of takings answers the host's input
 * services: native reads through `HostNativeRead`, and every other owner (files, marks, inventory,
 * Work) through `captureInput`/`replayInput` with that owner's codec. A miss refuses and never
 * reaches a live input. Coverage is only the kinds a bundle durably holds, never a whole document.
 */
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  readState,
  stateValue,
  appendStateLine,
  serializeState,
  type StatePath,
  updateState,
  stateKind,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import { z } from "zod";
const recordingMetadataKind = stateKind({
  schema: z.unknown(),
  place: (_folder: string, _id: string) => "Recording metadata",
  segments: (folder: string, id: string) => [folder, `${id}.json`],
});
const recordingFile = stateKind<unknown, readonly string[]>({
  schema: z.unknown(),
  place: () => "Recording file",
  segments: (...parts: string[]) => parts,
});
import { Clock, Effect, Exit, Schema } from "effect";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { canonicalJson } from "@pe/host-internal/native-read";
import { truncationSchema } from "@pe/agent-contracts";
import type { InvalidRead } from "@pe/host-internal/read-errors";
import {
  recordingPointSchema,
  recordingPointIdSchema,
  type RecordingPoint,
} from "@pe/agent-contracts";

export interface RecordingBounds {
  readonly maxBytes: number;
  readonly maxTakings: number;
}
/** The generated native catalog a bundle was recorded against; any contract change is a new bundle. */
export const nativeCatalogIdentity = () =>
  createHash("sha256").update(JSON.stringify(hostOpCatalog)).digest("hex");

const manifestSchema = Schema.Struct({
  version: Schema.Literal(FORMAT),
  build: Schema.String,
  catalog: Schema.String,
});
const temporaryId = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const observationTempName = new RegExp(
  "^(?:[a-f0-9]{64}\\.json\\." + temporaryId + "\\.tmp|\\.artifact-" + temporaryId + ")$",
);
const TRUNCATION = "truncation.json";
const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => refuse("io", String(error), 500) });
const missing = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";
const observationSha = (kind: string, outputVersion: string, bytes: string) =>
  createHash("sha256").update(`${kind}\n${outputVersion}\n${bytes}`).digest("hex");
const READ_SETS = "read-sets";
const observationOf = (taking: Taking) =>
  taking.outcome.kind === "answered" || taking.outcome.kind === "observed"
    ? taking.outcome.observation
    : null;

/**
 * Decodes one bundle for either side: manifest identity, size-bounded files, hash-named
 * observations. Only a capture writer may create a missing bundle; a reader refuses and writes nothing.
 */
const loadBundle = Effect.fn("Recording.load")(function* (
  dir: string,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
  storage?: StateDirectory,
) {
  const manifestPath = join(dir, "manifest.json");
  const takingsPath = join(dir, "takings.jsonl");
  const observations = join(dir, "observations");
  const manifest = { version: FORMAT, ...identity } as const;
  // Every file's size is checked against the bound before it is loaded.
  const sizeOf = (path: string) =>
    io(() =>
      stat(path).then(
        (found) => found.size,
        (error: unknown) => (missing(error) ? null : Promise.reject(error)),
      ),
    ).pipe(
      Effect.flatMap((size) =>
        size !== null && size > bounds.maxBytes
          ? Effect.fail(refuse("full", `${path} exceeds the recording bound`, 507))
          : Effect.succeed(size),
      ),
    );
  const bounded = (path: string, fallback: string | null) =>
    sizeOf(path).pipe(
      Effect.flatMap((size) =>
        size === null ? Effect.succeed(fallback) : io(() => readFile(path, "utf8")),
      ),
    );
  const readRecordingState = <A>(path: StatePath, decode: (bytes: Buffer) => A) =>
    Effect.try({
      try: () => stateValue(readState(path, decode)),
      catch: () => refuse("io", "Recording state is unavailable", 503),
    });
  const readMetadata = <A>(folder: string, id: string, decode: (text: string) => A) => {
    if (!storage) return Effect.succeed(undefined);
    const { path } = recordingMetadataKind.in(storage, folder, id);
    return sizeOf(path).pipe(
      Effect.flatMap(() => readRecordingState(path, (bytes) => decode(bytes.toString("utf8")))),
    );
  };
  const sameIdentity = (found: RecordingIdentity) =>
    found.build === identity.build && found.catalog === identity.catalog;
  if (storage) yield* sizeOf(manifestPath);
  const existing = storage
    ? ((yield* readRecordingState(recordingFile.in(storage, "manifest.json").path, (bytes) => {
        const text = bytes.toString("utf8");
        const found = Schema.decodeUnknownSync(Schema.fromJsonString(manifestSchema))(text);
        if (found.build !== identity.build || found.catalog !== identity.catalog)
          throw Error("Recording belongs to another build or catalog");
        return text;
      })) ?? null)
    : yield* bounded(manifestPath, null);
  if (existing === null) {
    if (!storage) return yield* refuse("missing", `No recording bundle at ${dir}`, 404);
    yield* io(() => mkdir(observations, { recursive: true }));
    yield* io(async () => updateState(recordingFile.in(storage, "manifest.json"), () => manifest));
  } else if (!storage) {
    const format = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Struct({ version: Schema.Json })),
    )(existing).pipe(Effect.mapError(() => refuse("tamper", "Recording manifest is damaged")));
    // No migration: a bundle of another format is refused, never read through a shim.
    if (format.version !== FORMAT)
      return yield* refuse(
        "mismatch",
        `Recording format ${JSON.stringify(format.version)} is not format ${FORMAT}; record it again`,
      );
    const found = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(manifestSchema))(
      existing,
    ).pipe(Effect.mapError(() => refuse("tamper", "Recording manifest is damaged")));
    if (found.build !== identity.build || found.catalog !== identity.catalog)
      return yield* refuse(
        "mismatch",
        `Recording was made by build ${found.build} against another catalog; it cannot answer this host`,
      );
  }
  const decodeTaking = Schema.decodeUnknownSync(Schema.fromJsonString(takingSchema));
  const decodeTakings = (text: string, live = false) => {
    const takings: Taking[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        takings.push(decodeTaking(line));
      } catch (error) {
        if (!live) throw error;
      }
    }
    if (live && text.length && !takings.length) throw Error("No current-format recording takings");
    return { text, takings };
  };
  const takingsFile =
    storage &&
    stateKind({
      place: () => "Recording takings",
      segments: () => ["takings.jsonl"],
      schema: z.custom<ReturnType<typeof decodeTakings>>(),
      parse: (text) => decodeTakings(text, true),
    }).in(storage);
  let replaceEmptyTakings = false;
  const { text, takings } = storage
    ? ((yield* readRecordingState(recordingFile.in(storage, "takings.jsonl").path, (bytes) => {
        try {
          return decodeTakings(bytes.toString("utf8"), true);
        } catch (error) {
          replaceEmptyTakings = true;
          throw error;
        }
      })) ?? { text: "", takings: [] })
    : yield* bounded(takingsPath, "").pipe(
        Effect.flatMap((value) =>
          Effect.try({
            try: () => decodeTakings(value ?? ""),
            catch: () => refuse("tamper", "Recording takings are damaged"),
          }),
        ),
      );
  const stored = new Set<string>();
  let used = Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(manifest));
  for (const taking of takings) {
    const sha = observationOf(taking);
    if (sha !== null && !stored.has(sha)) {
      const observation = yield* io(() =>
        stat(join(observations, `${sha}.json`)).catch((error: unknown) =>
          storage && missing(error) ? null : Promise.reject(error),
        ),
      );
      if (!observation) continue;
      stored.add(sha);
      used += observation?.size ?? 0;
    }
  }
  // A crash between the blob and taking append must not recover uncharged disk capacity.
  for (const name of yield* io(() =>
    readdir(observations).catch((error: unknown) => (missing(error) ? [] : Promise.reject(error))),
  )) {
    if (observationTempName.test(name)) {
      if (storage) yield* io(() => rm(join(observations, name), { force: true }));
      continue;
    }
    const sha = yield* Schema.decodeUnknownEffect(sha256Name)(
      name.endsWith(".json") ? name.slice(0, -5) : null,
    ).pipe(Effect.mapError(() => refuse("tamper", "Observation filename is not a SHA-256")));
    if (!stored.has(sha)) {
      used += (yield* io(() => stat(join(observations, name)))).size;
      stored.add(sha);
    }
  }
  const names = yield* io(() =>
    readdir(join(dir, READ_SETS)).catch((error: unknown) =>
      missing(error) ? [] : Promise.reject(error),
    ),
  );
  const sets: string[] = [];
  for (const name of names) {
    // A crashed atomic save may leave its uncommitted temp; charge its bytes, never publish it.
    const pending = name.endsWith(".json.tmp");
    const suffix = pending ? ".json.tmp" : ".json";
    const id = yield* Schema.decodeUnknownEffect(readSetIdName)(
      name.endsWith(suffix) ? name.slice(0, -suffix.length) : null,
    ).pipe(Effect.mapError(() => refuse("tamper", `Read-set filename ${name} is not host minted`)));
    used += (yield* io(() => stat(join(dir, READ_SETS, name)))).size;
    if (!pending) sets.push(id);
  }
  const pointNames = yield* io(() =>
    readdir(join(dir, "points")).catch((error: unknown) =>
      missing(error) ? [] : Promise.reject(error),
    ),
  );
  if (pointNames.length > bounds.maxTakings)
    return yield* refuse("full", "Recording has too many point metadata files", 507);
  const points: string[] = [];
  for (const name of pointNames) {
    const pending = name.endsWith(".json.tmp");
    const suffix = pending ? ".json.tmp" : ".json";
    const id = yield* Schema.decodeUnknownEffect(recordingPointIdSchema)(
      name.endsWith(suffix) ? name.slice(0, -suffix.length) : null,
    ).pipe(Effect.mapError(() => refuse("tamper", "Point filename is not host minted")));
    used += (yield* io(() => stat(join(dir, "points", name)))).size;
    if (!pending) points.push(id);
  }
  if (used > bounds.maxBytes || takings.length > bounds.maxTakings)
    return yield* refuse("full", "Recording exceeds its bounds", 507);
  const decodeTruncation = (text: string) => truncationSchema.parse(JSON.parse(text));
  const truncation = storage
    ? ((yield* readRecordingState(recordingFile.in(storage, TRUNCATION).path, (bytes) =>
        decodeTruncation(bytes.toString("utf8")),
      )) ?? null)
    : yield* bounded(join(dir, TRUNCATION), null).pipe(
        Effect.flatMap((marker) =>
          Effect.try({
            try: () => (marker === null ? null : decodeTruncation(marker)),
            catch: () => refuse("tamper", "Recording truncation marker is damaged"),
          }),
        ),
      );
  const reader: RecordingReader = {
    identity,
    takingCursor: () => takings.length,
    takingAt: (cursor) => takings[cursor],
    points: {
      ids: () => points.slice(),
      get: Effect.fn("Recording.point")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(recordingPointIdSchema)(id).pipe(
          Effect.mapError(() => refuse("point", "Point id is not host minted")),
        );
        if (storage) {
          const point = yield* readMetadata("points", name, (text) => {
            const point = Schema.decodeUnknownSync(Schema.fromJsonString(recordingPointSchema))(
              text,
            );
            if (point.id !== name || !sameIdentity(point.identity))
              throw Error("Point belongs to another build, catalog or name");
            return point;
          });
          return point ?? (yield* refuse("point", "No such recording point"));
        }
        const text = yield* bounded(join(dir, "points", `${name}.json`), null);
        if (text === null) return yield* refuse("point", "No such recording point");
        const point = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(recordingPointSchema),
        )(text).pipe(Effect.mapError(() => refuse("tamper", "Point metadata is damaged")));
        if (point.id !== name || !sameIdentity(point.identity))
          return yield* refuse("mismatch", "Point belongs to another build, catalog or name");
        return point;
      }),
    },
    candidates: (wanted: string) =>
      takings.filter((taking) => inputIdentity(taking.input) === wanted),
    taking: (id: string) => takings.find((taking) => taking.id === id),
    observation: Effect.fn("Recording.observation")(function* (taking: Taking) {
      const sha = observationOf(taking);
      if (sha === null) return yield* refuse("miss", "This taking holds no observation");
      if (storage) {
        const value = yield* readMetadata("observations", sha, (text) => {
          if (observationSha(taking.input.kind, taking.outputVersion, text) !== sha)
            throw Error("Observation hash does not match its address");
          return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text);
        });
        if (value !== undefined) return value;
        stored.delete(sha);
        return yield* refuse("miss", "No such observation");
      }
      const bytes = (yield* bounded(join(observations, `${sha}.json`), null)) ?? "";
      if (observationSha(taking.input.kind, taking.outputVersion, bytes) !== sha)
        return yield* refuse("tamper", `Observation ${sha} does not hash to its name`);
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(bytes).pipe(
        Effect.mapError(() => refuse("tamper", `Observation ${sha} is not JSON`)),
      );
    }),
    coverage: () => [
      ...new Set(
        takings.flatMap((taking) =>
          taking.input.kind === "publication" ? [] : [taking.input.kind],
        ),
      ),
    ],
    truncation,
    readSets: {
      ids: () => sets.slice(),
      get: Effect.fn("Recording.readSet")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(readSetIdName)(id).pipe(
          Effect.mapError(() => refuse("context", "Read-set id is not host minted")),
        );
        const codec = Schema.fromJsonString(readSetRecordSchema);
        const record = storage
          ? yield* readMetadata(READ_SETS, name, (text) => {
              const record = Schema.decodeUnknownSync(codec)(text);
              if (record.id !== name || !sameIdentity(record.identity))
                throw Error("Read set belongs to another build, catalog or name");
              return record;
            })
          : yield* bounded(join(dir, READ_SETS, `${name}.json`), null).pipe(
              Effect.flatMap((text) =>
                text === null
                  ? Effect.succeed(undefined)
                  : Schema.decodeUnknownEffect(codec)(text).pipe(
                      Effect.mapError(() =>
                        refuse("tamper", `Read set ${name} is damaged or retired`),
                      ),
                    ),
              ),
            );
        if (!record) return yield* refuse("context", `No read set ${name} in this recording`);
        if (record.id !== name || !sameIdentity(record.identity))
          return yield* refuse("mismatch", `Read set ${name} belongs to another build or name`);
        const seen = new Set<string>();
        for (const entry of record.inputs) {
          const occurrence = canonicalJson([inputIdentity(entry.input), entry.scope, entry.start]);
          if (seen.has(occurrence))
            return yield* refuse("ambiguous", `Read set ${name} names one input occurrence twice`);
          seen.add(occurrence);
          const taking = takings.find((candidate) => candidate.id === entry.takingId);
          if (
            !taking ||
            inputIdentity(taking.input) !== inputIdentity(entry.input) ||
            taking.scope !== entry.scope
          )
            return yield* refuse("mismatch", `Read set ${name} links a taking of another input`);
        }
        for (const takingId of Object.values(record.takingLinks))
          if (!takings.some((candidate) => candidate.id === takingId))
            return yield* refuse("miss", `Read set ${name} links a missing taking`);
        return record;
      }),
    },
  };
  return {
    reader,
    takings,
    stored,
    sets,
    points,
    used,
    takingsFile,
    replaceEmptyTakings,
    needsTakingNewline: !!text && !text.endsWith("\n"),
    observations,
  };
});

/** Opens an existing bundle for replay. A missing, damaged, foreign or oversized bundle refuses. */
export const openRecordingReader = (
  dir: string,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
): Effect.Effect<RecordingReader, InvalidRead> =>
  loadBundle(dir, identity, bounds).pipe(Effect.map((bundle) => bundle.reader));

/** Opens or creates the bundle capture appends to, under the same identity and bounds checks. */
export const openRecordingWriter = Effect.fn("Recording.writer")(function* (
  storage: StateDirectory,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
) {
  const dir = storage.path;
  const { reader, takings, observations, ...loaded } = yield* loadBundle(
    dir,
    identity,
    bounds,
    storage,
  );
  const takingsFile = loaded.takingsFile!;
  let attempts = 0;
  let truncated = reader.truncation;
  const clock = yield* Clock.Clock;
  type Bundle = Effect.Success<ReturnType<typeof loadBundle>>;
  const transaction = <A>(save: (fresh: Bundle) => Effect.Effect<A, InvalidRead>) =>
    Effect.promise(() =>
      serializeState(takingsFile.path, () =>
        Effect.runPromiseExit(
          loadBundle(dir, identity, bounds, storage).pipe(Effect.flatMap(save)),
        ),
      ),
    ).pipe(
      Effect.flatMap((result) =>
        Exit.isSuccess(result) ? Effect.succeed(result.value) : Effect.failCause(result.cause),
      ),
    );
  const keepReadSet = Effect.fn("Recording.keepReadSet")(function* (record: InputReadSetRecord) {
    const bytes = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(readSetRecordSchema))(
      record,
    ).pipe(Effect.mapError(() => refuse("input", "Read-set metadata is not encodable", 400)));
    if (record.identity.build !== identity.build || record.identity.catalog !== identity.catalog)
      return yield* refuse("mismatch", "Read-set metadata names another build");
    const file = recordingMetadataKind.in(storage, READ_SETS, record.id);
    yield* transaction((fresh) =>
      Effect.gen(function* () {
        const previous = yield* io(() =>
          stat(file.path).then(
            (info) => info.size,
            (error: unknown) => (missing(error) ? 0 : Promise.reject(error)),
          ),
        );
        if (fresh.used - previous + Buffer.byteLength(bytes) > bounds.maxBytes)
          return yield* refuse(
            "full",
            `Recording is full; read set ${record.id} was not kept`,
            507,
          );
        yield* io(async () =>
          updateState(
            file,
            () => bytes,
            (text) => text,
          ),
        );
      }),
    );
    if (!loaded.sets.includes(record.id)) loaded.sets.push(record.id);
  });
  return {
    ...reader,
    points: {
      ...reader.points,
      keep: Effect.fn("Recording.keepPoint")(function* (point: RecordingPoint) {
        const bytes = yield* Schema.encodeUnknownEffect(
          Schema.fromJsonString(recordingPointSchema),
        )(point).pipe(
          Effect.mapError(() => refuse("input", "Point metadata is not encodable", 400)),
        );
        if (point.identity.build !== identity.build || point.identity.catalog !== identity.catalog)
          return yield* refuse("mismatch", "Point belongs to another build or catalog");
        yield* transaction((fresh) =>
          Effect.gen(function* () {
            if (fresh.points.includes(point.id))
              return yield* refuse("point", "Point already exists");
            if (
              fresh.used + Buffer.byteLength(bytes) > bounds.maxBytes ||
              fresh.points.length >= bounds.maxTakings
            )
              return yield* refuse("full", "Recording is full; point was not kept", 507);
            yield* io(async () =>
              updateState(
                recordingMetadataKind.in(storage, "points", point.id),
                () => bytes,
                (text) => text,
              ),
            );
          }),
        );
        loaded.points.push(point.id);
      }),
    },
    readSets: { ...reader.readSets, keep: keepReadSet },
    get truncation() {
      return truncated;
    },
    capture: {
      begin: () => (truncated ? null : ++attempts),
      truncated: () => truncated,
      stop: (at, reason, source) =>
        Effect.suspend(() => {
          if (truncated) return Effect.void;
          const op = truncationSchema.shape.op.safeParse(source.op);
          truncated = {
            at,
            stoppedAt: clock.currentTimeMillisUnsafe(),
            reason,
            site: source.site,
            op: op.success ? op.data : "unknown",
          };
          // ponytail: best-effort marker; on an already failed disk only this process knows.
          return io(() => writeFile(join(dir, TRUNCATION), JSON.stringify(truncated))).pipe(
            Effect.orElseSucceed(() => undefined),
          );
        }),
    },
    append: Effect.fn("Recording.append")(function* (input: TakingInput, outcome: Outcome) {
      const holds = outcome.kind === "answered" || outcome.kind === "observed";
      const bytes = holds ? canonicalJson(outcome.value) : "";
      const sha = holds ? observationSha(input.input.kind, input.outputVersion, bytes) : "";
      const taking: Taking = {
        version: FORMAT,
        id: randomUUID(),
        at: clock.currentTimeMillisUnsafe(),
        ...input,
        outcome:
          outcome.kind === "answered"
            ? { kind: "answered", observation: sha, ...outcome.answer }
            : outcome.kind === "observed"
              ? { kind: "observed", observation: sha }
              : outcome,
      };
      const line = `${JSON.stringify(taking)}\n`;
      yield* transaction((fresh) =>
        Effect.gen(function* () {
          const blob = holds && !fresh.stored.has(sha) ? Buffer.byteLength(bytes) : 0;
          const delimiter = fresh.needsTakingNewline ? 1 : 0;
          if (
            fresh.takings.length >= bounds.maxTakings ||
            fresh.used + Buffer.byteLength(line) + blob + delimiter > bounds.maxBytes
          )
            return yield* refuse("full", "Recording is full; this taking was not kept", 507);
          yield* io(async () => {
            if (holds) {
              await stat(observations);
              await writeArtifact(
                observations,
                recordingMetadataKind.in(storage, "observations", sha),
                bytes,
              );
            }
            if (fresh.replaceEmptyTakings) {
              const written = updateState(
                takingsFile,
                (current) => (current?.takings.length ? undefined : line),
                (text) => text ?? "",
              );
              if (!written) throw Error("Recording changed during its save");
            } else {
              appendStateLine(takingsFile.path, line.trimEnd());
            }
          });
          takings.length = 0;
          for (const row of fresh.takings) takings.push(row);
          takings.push(taking);
        }),
      );
      return taking;
    }),
  } satisfies RecordingWriter;
});
