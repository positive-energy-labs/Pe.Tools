import { join } from "node:path";
import { Effect, FileSystem, Schema, SchemaGetter } from "effect";
import type { Types } from "effect";
import {
  emptyThreadHead,
  emptyThreadLifecycle,
  harnessEventSchema,
  harnessIds,
  harnessModelSchema,
  harnessThreadSummarySchema,
  promptCapabilitiesSchema,
  runRefSchema,
  threadHeadSchema,
  threadLifecycleSchema,
  traitOptionSchema,
  type HarnessEvent,
} from "@pe/agent-contracts";
import { fromStandardSchema } from "@pe/host-contracts/contracts";

/**
 * The thread store on disk (ADR 0029 rule 7): `<root>/<id>/meta.json` and `events.jsonl`, decoded,
 * never cast. Event lines are the `HarnessEvent` contract (zod, the wire the web reads) under an
 * Effect decode; `meta.json` is the record `writeMeta` writes, defaults filling what older builds
 * did not write.
 */
export const HarnessEventLine = Schema.fromJsonString(
  fromStandardSchema(harnessEventSchema, "HarnessEvent"),
);
const eventSequence = Schema.fromJsonString(Schema.Struct({ seq: Schema.Int }));

const summary = harnessThreadSummarySchema.shape;
const contract = <T>(schema: Parameters<typeof fromStandardSchema<T>>[0], id: string) =>
  fromStandardSchema(schema, id);

const fields = {
  origin: Schema.optionalKey(contract(summary.origin.unwrap(), "ThreadOrigin")),
  id: Schema.String,
  harness: Schema.Literals(harnessIds),
  title: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  /** A head that no longer parses reads as empty; it is re-derivable from the thread events. */
  head: contract(threadHeadSchema.catch(emptyThreadHead), "ThreadHead").pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(emptyThreadHead)),
  ),
  lifecycle: contract(threadLifecycleSchema, "ThreadLifecycle").pipe(
    Schema.withDecodingDefaultTypeKey(Effect.sync(emptyThreadLifecycle)),
  ),
  tabs: contract(summary.tabs, "ThreadTabs").pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  /** Opaque here: `readWorkContext` decodes it and tolerates a stale shape. */
  workContext: Schema.optionalKey(Schema.Unknown),
  /** "Pea is pointing at" (ADR 0030 rule 10), newest last, kept until dismissed; `readPointers` decodes. */
  pointers: Schema.optionalKey(Schema.Unknown),
  consentRoot: Schema.optionalKey(contract(runRefSchema, "RunRef")),
  acpSessionId: Schema.NullOr(Schema.String),
  models: contract(harnessModelSchema.array(), "HarnessModels"),
  traits: contract(traitOptionSchema.array(), "TraitOptions").pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  traitValues: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed({})),
  ),
  forkOf: Schema.NullOr(
    Schema.Struct({ threadId: Schema.String, acpSessionId: Schema.NullOr(Schema.String) }),
  ).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
  promptCapabilities: Schema.NullOr(contract(promptCapabilitiesSchema, "PromptCapabilities")).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null)),
  ),
};

/** What `meta.json` holds; the provider identity is absent on threads from before providers. */
export const ThreadMetaFile = Schema.Struct({
  ...fields,
  providerId: Schema.optionalKey(Schema.String),
  providerName: Schema.optionalKey(Schema.String),
});

/** A thread record in memory: the file with its provider identity filled, so both are required. */
const ThreadRecord = Schema.toType(
  Schema.Struct({ ...fields, providerId: Schema.String, providerName: Schema.String }),
);
export type Meta = Types.Mutable<typeof ThreadRecord.Type>;

/**
 * STORE-EXCEPTION: ADR 0039, harness/ threads remain outside the store kernel until T3
 * replaces this persistence. Keep the pre-provider identity defaults: removing them hides
 * a person's existing chat with only a log line. Retire them when T3 can open those chats.
 */
export const decodeThreadMeta = Effect.fn("thread.meta")(function* (
  text: string,
  providerName: (harness: Meta["harness"]) => string,
) {
  const record = ThreadMetaFile.pipe(
    Schema.decodeTo(ThreadRecord, {
      decode: SchemaGetter.transform((file) => ({
        ...file,
        providerId: file.providerId ?? file.harness,
        providerName: file.providerName ?? providerName(file.harness),
      })),
      encode: SchemaGetter.transform((meta) => meta),
    }),
  );
  const meta: Meta = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(record))(text);
  return meta;
});

/**
 * `events.jsonl` text to events. A line that does not decode is skipped and logged with its file
 * and line, never fatal: one torn or stale line must not cost the rest of the thread's memory.
 */
export const replayThreadEvents = Effect.fn("thread.replay")(function* (
  path: string,
  text: string,
) {
  // STORE-EXCEPTION: ADR 0039; T3 replaces this event decode and its logged skipped-line policy.
  const events: HarnessEvent[] = [];
  const skipped: number[] = [];
  let lastSeq = 0;
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(HarnessEventLine)(line));
    if (decoded._tag === "Success") {
      events.push(decoded.success);
      lastSeq = Math.max(lastSeq, decoded.success.seq);
    } else {
      // Skip rows outside the current schema and reserve their cursor. Saved Places live in metadata.
      const sequence = yield* Effect.result(Schema.decodeUnknownEffect(eventSequence)(line));
      if (sequence._tag === "Success") lastSeq = Math.max(lastSeq, sequence.success.seq);
      skipped.push(index + 1);
      yield* Effect.logWarning("thread event skipped: it does not decode").pipe(
        Effect.annotateLogs({ path, line: index + 1, issue: String(decoded.failure) }),
      );
    }
  }
  return { events, skipped, lastSeq };
});

/** One thread directory whose `meta.json` could not be read or decoded; the others still load. */
class ThreadUnreadable extends Schema.TaggedError<ThreadUnreadable>()("ThreadUnreadable", {
  dir: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `harness thread ${this.dir} skipped: it does not parse (${this.reason})`;
  }
}

/** The thread root itself cannot be created or listed: the store has nowhere to live. */
class ThreadStoreUnavailable extends Schema.TaggedError<ThreadStoreUnavailable>()(
  "ThreadStoreUnavailable",
  { root: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `harness thread store ${this.root} is unavailable (${this.reason})`;
  }
}

export type LoadedThread = { id: string; meta: Meta; events: HarnessEvent[]; lastSeq: number };

/** One thread's `meta.json` and `events.jsonl`. A torn event line is skipped; a bad record is not. */
export const loadThread = Effect.fn("thread.load")(function* (
  root: string,
  id: string,
  providerName: (harness: Meta["harness"]) => string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(root, id);
  const unreadable = (cause: unknown) => new ThreadUnreadable({ dir, reason: String(cause) });
  const eventsPath = join(dir, "events.jsonl");
  const { events, lastSeq } = yield* fs.exists(eventsPath).pipe(
    Effect.flatMap((present) => (present ? fs.readFileString(eventsPath) : Effect.succeed(""))),
    Effect.flatMap((text) => replayThreadEvents(eventsPath, text)),
    Effect.mapError(unreadable),
  );
  // STORE-EXCEPTION: ADR 0039; T3 replaces this decode and its logged skipped-thread policy.
  const meta = yield* fs.readFileString(join(dir, "meta.json")).pipe(
    Effect.flatMap((text) => decodeThreadMeta(text, providerName)),
    Effect.mapError(unreadable),
  );
  return { id, meta, events, lastSeq } satisfies LoadedThread;
});

/**
 * Every thread under `root`, replayed. A directory with no `meta.json` is not a thread; one whose
 * record does not decode is logged and left out, because one bad record must not keep the host from
 * starting. Only a root that cannot be made or listed fails the store.
 */
export const loadThreads = Effect.fn("thread.loadAll")(function* (
  root: string,
  providerName: (harness: Meta["harness"]) => string,
) {
  const fs = yield* FileSystem.FileSystem;
  const unavailable = (cause: unknown) =>
    new ThreadStoreUnavailable({ root, reason: String(cause) });
  // `.heads` holds heads of ids that are not harness threads: an MCP child or the web may name a thread first.
  yield* fs
    .makeDirectory(join(root, ".heads"), { recursive: true })
    .pipe(Effect.mapError(unavailable));
  const ids = yield* fs.readDirectory(root).pipe(Effect.mapError(unavailable));
  const loaded: LoadedThread[] = [];
  for (const id of ids) {
    if (!(yield* fs.exists(join(root, id, "meta.json")).pipe(Effect.orElseSucceed(() => false))))
      continue;
    const thread = yield* loadThread(root, id, providerName).pipe(
      Effect.catchTag("ThreadUnreadable", (error) =>
        Effect.logWarning(error.message).pipe(Effect.as(null)),
      ),
    );
    if (thread) loaded.push(thread);
  }
  return loaded;
});
