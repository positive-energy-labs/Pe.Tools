import { randomUUID } from "node:crypto";
import { DateTime, Effect, Schema } from "effect";
import { z } from "zod";
import {
  documentActTargetSchema,
  emptyThreadHead,
  headTargetSchema,
  putTargetSchema,
  readingKey,
  routeAddress,
  routeAt,
  targetKey,
  targetsLabel,
  threadHeadSchema,
  turnElementNamesObservationSchema,
  turnElementNamesSnapshotSchema,
  type Caller,
  type DocumentKey,
  type NavigationThread,
  type Pointer,
  type ReadingFrame,
  type ReadingRequest,
  type ThreadHead,
} from "@pe/agent-contracts";
import { SendInput, SessionRef, SessionRow } from "@pe/agent-contracts/pea-session";
import {
  read,
  keptStateKind,
  writeState,
  type StateDirectory,
  type StateRoot,
} from "@pe/host-contracts/kinds";
import { documentAcquisition, emitRevoke } from "./control.ts";
import { Refused } from "@pe/host-internal/refused";
import type { SessionEnginePort } from "./engine/background.ts";
import { StageSendDocuments, type RunDocuments } from "./engine/engine.ts";
import { SendScopeWriter } from "./request-identity.ts";
import { readTurnElementNames, type TurnElementNamesNativeRead } from "./turn-element-names.ts";
import { canonicalHostPlace, type AdmittedRoutes } from "./shell-place-intent.ts";
import {
  emptyWorkContext,
  rememberPlace,
  rememberTarget,
  threadWorkContextSchema,
  type ObserveDocument,
} from "./thread-work-context.ts";

const pointer = z.object({
  id: z.string(),
  route: z.string(),
  target: z.union([z.string(), z.record(z.string(), z.string())]),
  label: z.string(),
  at: z.string(),
});
const pendingDocuments = z.object({
  targets: z.array(documentActTargetSchema).max(32),
  complete: z.boolean(),
  selection: z.array(headTargetSchema).optional(),
});
const sessionMetadata = z.object({
  head: threadHeadSchema,
  pointers: z.array(pointer),
  work: threadWorkContextSchema,
  pendingDocuments: z.record(z.string(), pendingDocuments).optional(),
  targetRunOrdinal: z.number().int().optional(),
  runs: z.array(
    z.object({
      snapshot: turnElementNamesSnapshotSchema,
      names: turnElementNamesObservationSchema.optional(),
    }),
  ),
});
const metadataKind = keptStateKind({
  place: () => "Session metadata",
  schema: z.record(z.string(), sessionMetadata),
  segments: () => ["session-metadata.json"],
});
const emptyMetadata = (): z.infer<typeof sessionMetadata> => ({
  head: emptyThreadHead,
  pointers: [],
  work: emptyWorkContext(),
  runs: [],
});
const sessionRef = Schema.decodeUnknownSync(SessionRef);
const encodeRow = Schema.encodeSync(SessionRow);
export const activeSession = (row: SessionRow) =>
  ["queued", "starting", "running", "waiting"].includes(row.phase);

export function sessionMetadataOwner(
  root: StateRoot | StateDirectory,
  observeDocument?: ObserveDocument,
  knownSession: (id: SessionRef) => boolean = () => false,
  admittedRoutes?: AdmittedRoutes,
) {
  const file = metadataKind.in(root);
  const saved = read(file);
  const metadata = new Map(Object.entries(saved.kind === "ok" ? saved.value : {}));
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const get = (ref: SessionRef) => metadata.get(ref) ?? emptyMetadata();
  const write = (entries: ReadonlyMap<string, z.infer<typeof sessionMetadata>>) => {
    if (saved.kind === "kept") throw Error("Session metadata is unreadable. Its file was kept.");
    writeState(file, JSON.stringify(Object.fromEntries([...metadata, ...entries])));
    for (const [ref, value] of entries) metadata.set(ref, value);
  };
  const set = (ref: SessionRef, value: z.infer<typeof sessionMetadata>) => {
    write(new Map([[ref, value]]));
    notify();
  };

  const readHead = (id: string) => get(sessionRef(id)).head;
  const rememberTargets = (meta: z.infer<typeof sessionMetadata>, head: ThreadHead) =>
    head.targets.reduce(
      (context, { request, label }) =>
        rememberTarget(context, request, label, observeDocument).context,
      meta.work,
    );

  const pointerRef = (id: string) => {
    const ref = sessionRef(id);
    if (!knownSession(ref)) throw Error("Unknown session");
    return ref;
  };
  const pointers = {
    read: (id: string) => ({ threadId: id, pointers: get(pointerRef(id)).pointers }),
    point: (id: string, input: Omit<Pointer, "id" | "at">) => {
      const ref = pointerRef(id);
      const meta = get(ref);
      const existing = meta.pointers.find(
        ({ route, target, label }) =>
          route === input.route &&
          JSON.stringify(target) === JSON.stringify(input.target) &&
          label === input.label,
      );
      if (existing) return { threadId: id, pointers: meta.pointers };
      const next = [...meta.pointers, { ...input, id: randomUUID(), at: new Date().toISOString() }];
      set(ref, { ...meta, pointers: next });
      return { threadId: id, pointers: next };
    },
    dismiss: (id: string, pointerId: string) => {
      const ref = pointerRef(id);
      const meta = get(ref);
      const next = meta.pointers.filter(({ id }) => id !== pointerId);
      if (next.length !== meta.pointers.length) set(ref, { ...meta, pointers: next });
      return { threadId: id, pointers: next };
    },
  };

  const prepareTargets = (
    input: z.infer<typeof putTargetSchema>["targets"],
    current: ThreadHead,
    caller: Extract<Caller, { kind: "human" | "pea" }>,
    observe: ObserveDocument | undefined,
  ): ThreadHead["targets"] => {
    const revision = current.revision + 1;
    const at = new Date().toISOString();
    return input.map(({ request, label }) => {
      const observed = observe?.(request);
      label ||= observed?.name;
      const held = current.targets.find(
        (target) => targetKey(target.request) === targetKey(request),
      );
      if (held) return { ...held, ...(label ? { label } : {}) };
      const lifetime = observed?.lifetime;
      return {
        request,
        ...(label ? { label } : {}),
        admission:
          caller.kind === "human" && lifetime && documentAcquisition(lifetime) === null
            ? {
                lifetime,
                revision,
                at,
                via: caller.via,
                ...(caller.device ? { device: caller.device } : {}),
                ...(caller.login ? { login: caller.login } : {}),
              }
            : null,
      };
    });
  };
  const revokeRemoved = (id: string, previous: ThreadHead, next: ThreadHead) => {
    const keys = new Set(next.targets.map(({ request }) => targetKey(request)));
    for (const target of previous.targets)
      if (target.admission && !keys.has(targetKey(target.request)))
        emitRevoke(id, target.admission.lifetime);
  };

  const heads = {
    read: readHead,
    subscribe,
    rekey(moves: readonly { from: DocumentKey; to: DocumentKey }[]) {
      const entries = new Map<string, z.infer<typeof sessionMetadata>>();
      for (const [id, meta] of metadata) {
        const { head } = meta;
        let { targets, revision } = head;
        for (const { from, to } of moves) {
          if (from === to || !targets.some(({ request }) => request.key === from)) continue;
          const exists = targets.some(({ request }) => request.key === to);
          revision++;
          targets = targets.flatMap((target) =>
            target.request.key !== from
              ? [target]
              : exists
                ? []
                : [{ ...target, request: { kind: "document" as const, key: to } }],
          );
        }
        if (revision === head.revision) continue;
        const next = { targets, revision };
        entries.set(id, { ...meta, head: next, work: rememberTargets(meta, next) });
      }
      if (entries.size) write(entries);
      return entries.size ? notify : () => {};
    },
    set(
      id: string,
      input: z.infer<typeof putTargetSchema>,
      caller: Extract<Caller, { kind: "human" | "pea" }>,
      door: string,
    ) {
      const ref = sessionRef(id);
      const current = get(ref);
      if (current.head.revision !== input.expectedRevision)
        return { ok: false, why: "stale", head: current.head } as const;
      const revision = current.head.revision + 1;
      const keys = new Set(input.targets.map(({ request }) => targetKey(request)));
      if (keys.size !== input.targets.length)
        throw new Refused({
          code: "grant.required",
          door,
          reason: "A thread targets each document once.",
        });
      const targets = prepareTargets(input.targets, current.head, caller, observeDocument);
      const head = { targets, revision };
      set(ref, { ...current, head, work: rememberTargets(current, head) });
      revokeRemoved(id, current.head, head);
      return { ok: true, why: "set", head } as const;
    },
    observe(
      id: string,
      listener: (value: { value: ThreadHead & { pointers: readonly Pointer[] } }) => void,
    ) {
      const publish = () =>
        listener({ value: { ...readHead(id), pointers: get(sessionRef(id)).pointers } });
      const release = subscribe(publish);
      publish();
      return release;
    },
  };

  const discardDocuments = (session: SessionRef, messageId: string) => {
    const current = get(session);
    if (!current.pendingDocuments?.[messageId]) return;
    const { [messageId]: _discarded, ...pending } = current.pendingDocuments;
    set(session, { ...current, pendingDocuments: pending });
  };
  const runDocuments: RunDocuments = {
    discard: discardDocuments,
    keys: (session) => readHead(session).targets.map(({ request }) => request.key),
    start(ref, messageId, ordinal) {
      const current = get(ref.thread);
      const pendingByMessage = current.pendingDocuments;
      const pending = pendingByMessage?.[messageId];
      if (!pendingByMessage || !pending) return;
      const { [messageId]: _started, ...remaining } = pendingByMessage;
      const { selection, ...captured } = pending;
      const snapshot = turnElementNamesSnapshotSchema.parse({
        ...captured,
        thread: ref.thread,
        turnId: ref.turn,
      });
      const previous = current.head;
      let head = previous;
      let targetRunOrdinal = current.targetRunOrdinal;
      if (selection && ordinal >= (targetRunOrdinal ?? -1)) {
        targetRunOrdinal = ordinal;
        const revision = previous.revision + 1;
        const targets = selection.map((target) => {
          const held = previous.targets.find(
            ({ request }) => targetKey(request) === targetKey(target.request),
          );
          if (held) return { ...held, ...(target.label ? { label: target.label } : {}) };
          return {
            ...target,
            admission: target.admission ? { ...target.admission, revision } : null,
          };
        });
        if (
          targets.length !== previous.targets.length ||
          targets.some(({ request, label }, index) => {
            const held = previous.targets[index];
            return !held || targetKey(request) !== targetKey(held.request) || label !== held.label;
          })
        )
          head = { targets, revision };
      }
      set(ref.thread, {
        ...current,
        head,
        targetRunOrdinal,
        pendingDocuments: remaining,
        runs: [...current.runs, { snapshot }],
      });
      revokeRemoved(ref.thread, previous, head);
    },
  };

  const elementReads = new Map<string, Promise<unknown>>();
  return {
    heads,
    runDocuments,
    pointers,
    subscribe,
    observe(request: ReadingRequest, emit: (frame: ReadingFrame) => void) {
      if (request.kind !== "thread-head") return;
      return heads.observe(request.thread, ({ value }) =>
        emit({
          kind: "snapshot",
          key: readingKey(request),
          value,
        }),
      );
    },
    targets: (rows: readonly SessionRow[]) =>
      rows.flatMap(({ ref, title }) =>
        readHead(ref).targets.flatMap(({ admission }) =>
          admission ? [{ thread: ref, title, lifetime: admission.lifetime }] : [],
        ),
      ),
    shellSnapshot: (rows: readonly SessionRow[]) =>
      rows.map((row) => ({ id: row.ref, head: readHead(row.ref), session: encodeRow(row) })),
    directory: (rows: readonly SessionRow[]): NavigationThread[] =>
      rows.slice(0, 200).map((row) => ({
        id: row.ref,
        route: "chat",
        label: row.title.slice(0, 300),
        context: targetsLabel(readHead(row.ref).targets) ?? "",
        state: row.phase,
        revision: readHead(row.ref).revision,
        url: routeAddress("chat").link({}, { thread: row.ref }),
        reason: null,
      })),
    workContexts: (rows: readonly SessionRow[]) =>
      [...rows]
        .sort((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
        .map(({ ref }) => ({ threadId: ref, context: get(ref).work })),
    send: (engine: SessionEnginePort, input: typeof SendInput.Type) =>
      Effect.gen(function* () {
        const scopeWriter = yield* SendScopeWriter;
        const selection = putTargetSchema.safeParse({
          targets: input.context.targets ?? [],
          expectedRevision: 0,
        });
        if (!selection.success)
          return { ok: false, refusal: "refused", detail: "A document target is invalid" } as const;
        const { targets: contextTargets } = selection.data;
        if (
          new Set(contextTargets.map(({ request }) => targetKey(request))).size !==
          contextTargets.length
        )
          return {
            ok: false,
            refusal: "refused",
            detail: "A thread targets each document once.",
          } as const;

        const observed = contextTargets.map(({ request, label }) => ({
          request,
          label,
          document: observeDocument?.(request) ?? null,
        }));
        const targets = observed.flatMap(({ document }) =>
          document?.lifetime ? [document.lifetime] : [],
        );
        const result = yield* engine.handle.send(input).pipe(
          Effect.provideService(StageSendDocuments, (session, messageId) =>
            Effect.try(() => {
              const current = get(session);
              if (current.pendingDocuments?.[messageId]) return () => {};
              const captured = pendingDocuments.parse({
                targets: targets.slice(0, 32),
                complete: targets.length <= 32 && targets.length === observed.length,
                selection:
                  scopeWriter && input.context.targets !== undefined
                    ? prepareTargets(
                        contextTargets,
                        emptyThreadHead,
                        scopeWriter,
                        (request) =>
                          observed.find((entry) => targetKey(entry.request) === targetKey(request))
                            ?.document ?? null,
                      )
                    : undefined,
              });
              set(session, {
                ...current,
                pendingDocuments: { ...current.pendingDocuments, [messageId]: captured },
              });
              return () => discardDocuments(session, messageId);
            }),
          ),
        );
        if (!result.ok) return result;
        const { session } = result.value;
        yield* Effect.try(() => {
          const current = get(session);
          let work = current.work;
          for (const { request, label, document } of observed)
            work = rememberTarget(work, request, label, () => document).context;
          for (const link of input.context.workLinks ?? []) {
            const place = URL.parse(link, "http://place.invalid");
            if (!place || place.origin !== "http://place.invalid") continue;
            const route =
              routeAt(place.pathname) ??
              admittedRoutes?.().find(({ address }) => address === place.pathname)?.key;
            if (!route) continue;
            const canonical = canonicalHostPlace(route, link, admittedRoutes);
            if (canonical.ok) work = rememberPlace(work, route, canonical.link);
          }
          if (work !== current.work) set(session, { ...current, work });
        }).pipe(
          Effect.catch((error) => Effect.logWarning("Session metadata could not be kept", error)),
        );
        return result;
      }),
    readTurnElementNames(
      input: Parameters<typeof readTurnElementNames>[1],
      readNative: TurnElementNamesNativeRead,
    ) {
      const key = JSON.stringify([input.thread, input.turnId]);
      const read = (elementReads.get(key) ?? Promise.resolve())
        .catch(() => {})
        .then(async () => {
          const ref = sessionRef(input.thread);
          const held = get(ref).runs.find(({ snapshot }) => snapshot.turnId === input.turnId);
          if (!held) throw Error("This T3 run has no pinned document lifetimes.");
          if (
            held.names &&
            input.ids.every((id) => held.names?.entries.some(({ elementId }) => elementId === id))
          )
            return held.names;
          const names = await readTurnElementNames(held.snapshot, input, readNative, held.names);
          const current = get(ref);
          set(ref, {
            ...current,
            runs: current.runs.map((entry) => (entry === held ? { ...entry, names } : entry)),
          });
          return names;
        });
      elementReads.set(key, read);
      return read.finally(() => {
        if (elementReads.get(key) === read) elementReads.delete(key);
      });
    },
  };
}
