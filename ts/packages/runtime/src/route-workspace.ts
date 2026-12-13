import type {
  WorkMove,
  WorkRead,
  WorkRoutes,
  WorkWrite as CoreWorkWrite,
} from "@pe/host-core/services";
import type { Writer } from "@pe/host-core/identity";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import type { HostWorkRegistration } from "@pe/host-contracts/agent";
import type { SheetSlotData } from "@pe/host-contracts/agent/slots";
import {
  bindWork,
  isFileWorkRoute,
  workCounts,
  workHandle,
  workKey,
  parseWorkKey,
  type WorkKey,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import {
  applyPatches,
  stampChanges,
  draftEditSchema,
  canonicalRouteInput,
  refuse,
  shellTimelineActor,
  workAuthorOf,
  workEditAck,
  type WorkAuthor,
  type ShellTimelineActor,
  type RouteEnvelope,
  type RouteStatePatch,
  type RouteStateWriteResult,
  type WorkWrite,
  type WorkWriteAck,
  HISTORY_META_MAX_BYTES,
  type HistoryMetaRefusalCode,
} from "@pe/host-contracts/agent";
import type { RouteStateSpec } from "@pe/host-contracts/agent";
import { z } from "zod";
import {
  projectWorks,
  sameStep,
  timelineJournal,
  type TimelinePart,
  type TimelineWork,
} from "./work-timeline.ts";
import type { ActionStatus, StepRef } from "@pe/host-contracts/agent";

export interface RouteWorkspaceRegistration extends HostWorkRegistration {
  /** Captured neutral schema; presentation decoding belongs at the host write boundary. */
  readonly historyDetail?: z.ZodType;
  /** Optional sheet slot metadata for `sheet.plan` / `sheet.apply`. */
  readonly sheet?: SheetSlotData;
}

/** One native Save As event: `id` is its lineage identity (lineageId#seq), never the key pair. */
export type LineageWorkMove = Readonly<{
  id: string;
  from: DocumentKey;
  to: DocumentKey;
}>;

/** A Work changed (a door write, or any core write the host announces): readers re-read it. */
export type RouteWorkspaceEvent = {
  type: "route_workspace";
  scope: WorkKey;
  route: string;
  /** The Work's revision once this change landed. */
  revision: number;
};

type WorkListener = (
  result: { value: Awaited<ReturnType<RouteWorkspace["read"]>> } | { error: string },
) => void;

/** Every action receipt the host holds, read fresh on each call. */
export type TimelineReceipts = () => Promise<readonly ActionStatus[]>;
export type RouteWorkspaceOptions = {
  registrations: readonly RouteWorkspaceRegistration[];
  workRead: WorkRead["Service"];
  workWrite: CoreWorkWrite["Service"];
  workRoutes: WorkRoutes["Service"];
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

const ENVELOPE_VERSION = 1;
// Retired close-sweep metadata contains no authored Work. Keep it out of the census.
const OPEN_REGISTER = { targetKey: "open-work", route: "register" };

/** A Save As refused whole because a successor key already holds Work; typed through to Inventory. */
export class SaveAsOccupied extends Error {
  readonly code = "save-as.occupied";
  readonly routes: readonly string[];
  constructor(routes: readonly string[]) {
    super(`Save As Work destination is occupied for '${routes.join("', '")}'.`);
    this.routes = routes;
  }
}

/** The person or Pea a writer writes for: a Page writes for its initiator. */
const actorOf = (writer: Writer): ShellTimelineActor =>
  shellTimelineActor(
    writer.caller.kind === "page" && writer.caller.initiator
      ? writer.caller.initiator
      : writer.caller,
  );

/**
 * The stateless Work door over core WorkRead and WorkWrite: it validates, stamps, admits and
 * announces; it holds no Work and no history. Its write tail only orders announcements and Save As.
 */
export class RouteWorkspace {
  readonly #registry = new Map<string, RouteWorkspaceRegistration>();
  #tail = Promise.resolve();
  #lineageBlocked = false;
  /** An occupied-destination refusal, held until a Work write changes the store. */
  readonly #heldLineage = new Map<string, SaveAsOccupied>();
  readonly #observations = new Map<string, (listener: WorkListener) => () => void>();
  readonly #listeners = new Set<(event: RouteWorkspaceEvent) => void>();
  private readonly options: RouteWorkspaceOptions;
  constructor(options: RouteWorkspaceOptions) {
    this.options = options;
    for (const registration of options.registrations) {
      this.register(registration);
    }
    this.ready = this.#retireRoutes();
  }

  /** Startup retirement uses only indexed identities, never the retired Work's schema. */
  readonly ready: Promise<void>;
  async #retireRoutes(specs = this.options.registrations.map(({ spec }) => spec)): Promise<void> {
    const retired = new Set(specs.flatMap((spec) => spec.retired ?? []));
    if (!retired.size) return;
    for (const route of retired)
      if (this.#registry.has(route))
        throw Error(`Retired Work route is still registered: ${route}`);
    await this.options.run(this.options.workWrite.retireRoutes([...retired]));
  }

  /** A trusted plugin's lifetime owns registration, never its saved Work bytes. */
  register(registration: RouteWorkspaceRegistration): () => void {
    const route = registration.spec.route;
    const stamp = registration.spec.schemaVersion ?? 1;
    if (!Number.isSafeInteger(stamp) || stamp < 1) throw new Error("Invalid Work schema version");
    if (route.includes(":")) throw new Error(`route name '${route}' cannot contain ':'`);
    if (this.#registry.has(route)) throw new Error(`duplicate route '${route}'`);
    // A file route's Work is a file's and every other route's is a document's (`workKeySchema`).
    if ((registration.spec.scopeKind === "file") !== isFileWorkRoute(route))
      throw new Error(`route '${route}' cannot bind ${registration.spec.scopeKind} Work`);
    toJsonSchema(registration.spec.schema);
    this.#registry.set(route, registration);
    // Core checks every put against the route as registered here, and reads its stamp.
    const unregister = this.options.workRoutes.register(route, {
      check: (doc) => storedProblem(registration.spec, doc),
      schemaVersion: stamp,
    });
    return () => {
      if (this.#registry.get(route) !== registration) return;
      this.#registry.delete(route);
      unregister();
    };
  }

  /** The routes whose Work a document holds: these and `also`, never a file Work route. */
  #documentRoutes(also: Iterable<string> = []): string[] {
    return [...new Set([...this.#registry.keys(), ...also])].filter(
      (route) => !isFileWorkRoute(route),
    );
  }

  admittedRoutes(): import("@pe/host-contracts/agent").AdmittedView[] {
    return [];
  }

  /** The Work spec registered for a route: a door every route shares (the sheet pair) resolves its owner here. */
  spec(workRoute: string): RouteStateSpec<z.ZodType> | undefined {
    return this.#registry.get(workRoute)?.spec;
  }

  /** The sheet slot of the route that owns this Work, if it declares one. */
  sheet(workRoute: string): SheetSlotData | undefined {
    return this.#registry.get(workRoute)?.sheet;
  }

  settingsOwners(works: readonly WorkKey[]): readonly string[] {
    return [
      ...new Set(
        works.flatMap(({ route }) => this.#registry.get(route)?.spec.settingsOwners ?? []),
      ),
    ];
  }

  list() {
    return [...this.#registry.values()].map(({ spec }) => ({
      route: spec.route,
      title: spec.title,
      description: spec.description,
    }));
  }

  /** Persisted instances, not the registration catalogue. Never calls read/view or carry-over. */
  async instances() {
    return this.#serialized(async () => {
      await this.ready;
      const census = await this.options.run(this.options.workRead.list);
      let invalidIdentities = 0;
      const works = census.records.flatMap((record) => {
        if (record.route === OPEN_REGISTER.route && record.address === OPEN_REGISTER.targetKey)
          return [];
        const scope = parseWorkKey(record.address);
        if (scope?.route !== record.route) {
          invalidIdentities++;
          return [];
        }
        const spec = this.#registry.get(record.route)?.spec;
        // Work under another schema stamp, or that no longer decodes, is listed `unreadable` (so
        // the chat it was linked to can say so) and stays as stored until the next save replaces it.
        const doc = spec && record.current ? decodeStored(spec, record.doc) : undefined;
        return [
          {
            id: workKey(scope),
            scope,
            route: record.route,
            title: spec?.title ?? record.route,
            revision: doc === undefined ? null : record.revision,
            state: !spec
              ? ("unregistered" as const)
              : doc === undefined
                ? ("unreadable" as const)
                : ("ready" as const),
            unfinished:
              spec && doc !== undefined ? workCounts(doc, spec.editable ?? []).unfinished : 0,
          },
        ];
      });
      return {
        works,
        unreadable: invalidIdentities,
        truncated: census.truncated,
        available: true,
      };
    });
  }

  /** The route's Work at the scope; null when the route is unregistered or no Work exists yet. */
  read(scope: WorkKey, route: string) {
    return this.#read(scope, route, false);
  }

  /** A registered route at r0 includes schema defaults when available, and retained history. */
  view(scope: WorkKey, route: string) {
    return this.#read(scope, route, true, true);
  }

  async #read(scope: WorkKey, route: string, orEmpty: boolean, withHistory = false) {
    const registration = this.#registry.get(route);
    if (!registration) return null;
    const { spec } = registration;
    return this.#serialized(async () => {
      const envelope = await this.#load(scope, spec, orEmpty);
      if (!envelope) return null;
      return {
        ...(withHistory && { history: await this.#history(scope, envelope.revision) }),
        route,
        title: spec.title,
        description: spec.description,
        doc: structuredClone(envelope.doc),
        revision: envelope.revision,
        handle: workHandle(scope, envelope.revision),
        schemaVersion: envelope.schemaVersion ?? null,
        schema: toJsonSchema(spec.schema),
      };
    });
  }

  /**
   * The untrusted write envelope has no authorship field: the admitted writer is the author. Only a
   * person or Pea edits shared Work (a Page edits for its initiator).
   */
  write(
    scope: WorkKey,
    route: string,
    writer: Writer,
    input: WorkWrite,
    receipts?: TimelineReceipts,
  ) {
    const actor = actorOf(writer);
    if (actor.kind !== "human" && actor.kind !== "pea")
      return Promise.resolve(
        refuse(
          "refused",
          "Shared Work edits need a person or Pea",
          "Edit through a person or Pea.",
        ),
      );
    if (actor.kind === "human" && input.kind === "apply" && !input.press)
      return Promise.resolve(
        refuse("refused", "a human edit needs a press", "Mint a press before dispatch."),
      );
    return this.#apply(scope, route, writer, input.patches, input.expectedRevision, {
      ...input,
      trusted: false,
      receipts,
    });
  }

  /** A trusted host publication (readback, adoption), authored by the command's admitted writer. */
  publish(
    scope: WorkKey,
    route: string,
    writer: Writer,
    patches: RouteStatePatch[],
    expectedRevision: number,
    receiptId?: string,
  ) {
    return this.#apply(scope, route, writer, patches, expectedRevision, {
      kind: "apply",
      press: null,
      trusted: true,
      receiptId,
    });
  }

  async #apply(
    scope: WorkKey,
    route: string,
    writer: Writer,
    patches: RouteStatePatch[],
    expectedRevision: number,
    context: Pick<WorkWrite, "press" | "kind" | "restoreOf" | "label" | "meta"> & {
      trusted: boolean;
      receiptId?: string;
      /** Needed by a restore: the host's action receipts, read inside the write boundary. */
      receipts?: TimelineReceipts;
    },
  ): Promise<RouteStateWriteResult> {
    const by = workAuthorOf(actorOf(writer));
    if (scope.route !== route)
      return refuse(
        "refused",
        "Work identity does not match the route",
        "Use the Work key for this route.",
      );
    const registration = this.#registry.get(route);
    if (!registration) return unknownRoute(route);

    // Decode untrusted presentation once, before any Work mutation or history retention.
    let meta = context.meta;
    if (meta !== undefined) {
      const invalid = (code: HistoryMetaRefusalCode, error: string): RouteStateWriteResult => ({
        ok: false,
        kind: "refused",
        code,
        error,
        hint: `Submit detail matching the admitted route schema within ${HISTORY_META_MAX_BYTES} bytes.`,
      });
      // `meta` is typed JSON already (workWriteSchema); the door checks size and the route schema.
      if (new TextEncoder().encode(JSON.stringify(meta)).byteLength > HISTORY_META_MAX_BYTES)
        return invalid("meta_too_large", `History detail exceeds ${HISTORY_META_MAX_BYTES} bytes`);
      if (!registration.historyDetail?.safeParse(meta).success)
        return invalid("invalid_meta", "History detail does not match the admitted schema");
      // Capture submitted JSON before waiting on the write tail. Schema transforms never rewrite history.
      meta = structuredClone(meta);
    }
    return this.#serialized(async () => {
      const envelope = await this.#load(scope, registration.spec);
      if (!envelope)
        return refuse(
          "refused",
          "Work has no initial value",
          "Provide Work matching the current schema before editing.",
        );
      let write: ReturnType<CoreWorkWrite["Service"]["put"]>;
      if (context.kind === "restore") {
        // Every restore, from the step door or posted raw, passes the Timeline's one admission here,
        // inside the write boundary: the receipts are read after every earlier write has landed.
        // Core then enforces the fence, that no Revit write consumed it, and that it has not moved.
        const { acks } = await this.#history(scope, envelope.revision);
        const recorded = acks.findLast((ack) => ack.revision === context.restoreOf);
        if (
          !recorded ||
          canonicalRouteInput(recorded.inverse) !== canonicalRouteInput(patches) ||
          envelope.revision !== expectedRevision
        )
          return refuse(
            "refused",
            "this inverse is unknown or its paths changed",
            "Re-read Work and clear conflicting history.",
          );
        const refusal = await this.#restorable(
          scope,
          by,
          context.restoreOf,
          envelope,
          acks,
          context.receipts,
        );
        if (refusal) return refusal;
        write = this.options.workWrite.undo(scope, writer, {
          restoreOf: recorded.revision,
          expectedRevision,
        });
      } else {
        const applied = applyPatches(
          registration.spec,
          envelope,
          by,
          patches,
          expectedRevision,
          context.trusted,
        );
        const landed =
          (applied.ok &&
            (await registration.admit?.(applied.envelope.doc, patches, {
              scope,
              by,
              prior: envelope.doc,
            }))) ||
          applied;
        if (!landed.ok) return landed;
        write = this.options.workWrite.put(
          scope,
          {
            doc: landed.envelope.doc,
            expectedRevision,
            kind: context.trusted ? "publish" : "apply",
            ...(!context.trusted && { press: context.press }),
            ...(context.label !== undefined && { label: context.label }),
            ...(meta !== undefined && { meta }),
            ...(context.receiptId !== undefined && { receipt: context.receiptId }),
          },
          writer,
        );
      }
      const outcome = await this.options.run(Effect.result(write));
      if (outcome._tag === "Failure")
        return refuse(
          "refused",
          outcome.failure.message,
          "Re-read Work before retrying.",
          outcome.failure.problem === "work.stale" ? "stale_revision" : undefined,
        );
      const written = outcome.success;
      const { acks } = await this.#history(scope, written.revision);
      this.#announce(scope, written.revision);
      // The write's own evidence: the doc the patches landed on, so a caller that only sees the
      // outcome (a chat card reading a `pe_do` result) shows what is staged without a second read.
      return {
        ok: true,
        revision: written.revision,
        handle: workHandle(scope, written.revision),
        doc: structuredClone(written.doc),
        // A put that changed nothing keeps the revision; its evidence is the edit that made it.
        write: ackAt(acks, written.revision),
      };
    });
  }

  /** The Work's retained edits as the Timeline's acks, oldest first, and the first revision held. */
  async #history(scope: WorkKey, revision: number) {
    const edits = await this.options.run(
      this.options.workRead.history(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const acks = edits.map((edit) => workEditAck(scope, edit, edits));
    return { from: acks[0]?.revision ?? revision + 1, acks };
  }

  /** Each Work's value and retained acks as the Timeline reads them; an unregistered route is no member. */
  async #timelineWorks(works: readonly WorkKey[]): Promise<TimelineWork[]> {
    const read: TimelineWork[] = [];
    for (const key of works) {
      const view = await this.#read(key, key.route, true, true);
      if (view)
        read.push({
          key,
          snapshot: { revision: view.revision, doc: view.doc },
          acks: view.history?.acks ?? [],
        });
    }
    return read;
  }

  /** Retained, owner-written revisions for the shell's document history. */
  async documentWorkHistory(document: import("@pe/host-contracts/agent").DocumentKey) {
    return this.#serialized(async () => {
      const writes: WorkWriteAck[] = [];
      for (const route of this.#documentRoutes()) {
        const key = bindWork(route, document);
        const envelope = await this.#load(key, this.#registry.get(route)!.spec, false);
        if (envelope) writes.push(...(await this.#history(key, envelope.revision)).acks);
      }
      return writes;
    });
  }

  /**
   * The Timeline's admission of one restore (ADR 0042): it must be the caller's own next step on
   * this Work, in either direction, and no Revit write may hold it. Runs on the write tail.
   */
  async #restorable(
    scope: WorkKey,
    by: WorkAuthor,
    restoreOf: number | undefined,
    envelope: { revision: number; doc: unknown },
    acks: readonly WorkWriteAck[],
    receipts: TimelineReceipts | undefined,
  ): Promise<RouteStateWriteResult | null> {
    if (!receipts)
      return refuse(
        "refused",
        "A restore needs the host's receipts",
        "Undo through the Timeline step door.",
      );
    const part = projectWorks(
      [
        {
          key: scope,
          snapshot: { revision: envelope.revision, doc: envelope.doc },
          acks,
        },
      ],
      await receipts(),
      by,
    );
    const candidate = [part.undo, part.redo].find(
      (next) => next && "work" in next.ref && next.ref.revision === restoreOf,
    );
    if (!candidate)
      return refuse(
        "refused",
        `Restoring r${restoreOf} is not ${by === "pea" ? "Pea's" : "the person's"} own next Timeline step on this Work`,
        "Re-read the Timeline.",
      );
    return candidate.refusal ? refuse("refused", candidate.refusal, "Re-read the Timeline.") : null;
  }

  /**
   * The Works' rows and this author's next step each way (ADR 0042). `receipts` is every action
   * receipt the host holds: it is a required argument, so no caller can build the Timeline without
   * the Revit-write barrier.
   */
  async timeline(
    works: readonly WorkKey[],
    by: WorkAuthor,
    receipts: readonly ActionStatus[],
  ): Promise<TimelinePart> {
    return projectWorks(await this.#timelineWorks(works), receipts, by);
  }

  /**
   * Undo or redo the caller's own last step across these Works (ADR 0042: per author on every
   * Work). The restore is one `restore` revision whose inverse is the redo. It refuses, writing
   * nothing, when `expected` is not the step it would take, when a Revit write consumed the step,
   * or when the step's paths changed elsewhere.
   */
  async step(
    works: readonly WorkKey[],
    writer: Writer,
    direction: "undo" | "redo",
    expected: StepRef,
    /** Read once here to choose the step, and again inside each restore's write boundary. */
    receipts: TimelineReceipts,
  ): Promise<RouteStateWriteResult> {
    const by = workAuthorOf(actorOf(writer));
    const read = await this.#timelineWorks(works);
    const sampled = await receipts();
    const journals = read.map((work) => timelineJournal(work, sampled));
    const candidate = projectWorks(read, sampled, by, journals)[direction];
    if (!candidate) return refuse("refused", `Nothing to ${direction}`, "Re-read the Timeline.");
    if (!sameStep(candidate.ref, expected))
      return refuse(
        "refused",
        `The Timeline changed: ${direction} would now take "${candidate.ref.label}"`,
        "Re-read the Timeline.",
        "stale_revision",
      );
    if (candidate.refusal) return refuse("refused", candidate.refusal, "Re-read the Timeline.");
    const index = read.findIndex(
      (work) => "work" in candidate.ref && workKey(work.key) === workKey(candidate.ref.work),
    );
    const scope = read[index]!.key;
    let accepted: RouteStateWriteResult | undefined;
    const result = await journals[index]![direction](
      async (write) => {
        accepted = await this.write(scope, scope.route, writer, write, receipts);
        return accepted;
      },
      undefined,
      by,
    );
    return result.ok && accepted
      ? accepted
      : refuse("refused", result.ok ? "Nothing restored" : result.message, "Re-read the Timeline.");
  }

  /** Caller cells have no author; route-specific values and metadata are checked after stamping. */
  validateSeed(scope: WorkKey, seed: unknown): unknown {
    const registration = this.#registry.get(scope.route);
    if (!registration) throw Error(`Unknown Work route ${scope.route}`);
    const edit = draftEditSchema(z.unknown(), { deletable: true }).loose();
    const validate = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(validate);
      if (!node || typeof node !== "object") return;
      if (Object.hasOwn(node, "invalid")) throw Error("Caller seeds cannot supply invalid markers");
      for (const [key, value] of Object.entries(node)) {
        if (key === "edit") {
          if (value && typeof value === "object" && Object.hasOwn(value, "by"))
            z.never().parse(Reflect.get(value, "by"));
          if (value != null) edit.parse(value);
        }
        validate(value);
      }
    };
    validate(seed);
    // A stand-in author is only for complete preflight validation; these stamped bytes are never persisted.
    registration.spec.schema.parse(stampChanges(seed, undefined, "human", 0));
    return seed;
  }

  /** The journal calls this only after consent. Core's revision-0 fence makes absence a compare-and-set. */
  async start(
    scope: WorkKey,
    seed: unknown,
    writer: Writer,
    receiptId?: string,
  ): Promise<RouteStateWriteResult> {
    const by = workAuthorOf(actorOf(writer));
    const input = this.validateSeed(scope, seed);
    const registration = this.#registry.get(scope.route);
    if (!registration) throw Error(`Unknown Work route ${scope.route}`);
    const doc = registration.spec.schema.parse(stampChanges(input, undefined, by, 0));
    return this.#serialized(async () => {
      const write = this.options.workWrite.put(
        scope,
        {
          doc,
          expectedRevision: 0,
          kind: "publish",
          ...(receiptId !== undefined && { receipt: receiptId }),
        },
        writer,
      );
      const outcome = await this.options.run(Effect.result(write));
      if (outcome._tag === "Failure")
        return outcome.failure.problem === "work.stale"
          ? refuse("refused", "Work already exists", "Open the existing Work.")
          : refuse("refused", outcome.failure.message, "Re-read Work before retrying.");
      const written = outcome.success;
      const { acks } = await this.#history(scope, written.revision);
      this.#announce(scope, written.revision);
      return {
        ok: true,
        revision: written.revision,
        handle: workHandle(scope, written.revision),
        doc: structuredClone(written.doc),
        write: ackAt(acks, written.revision),
      };
    });
  }

  observe(
    scope: WorkKey,
    route: string,
    listener: WorkListener,
    orEmpty = false,
    withHistory = false,
  ): () => void {
    const target = workKey(scope);
    const key = JSON.stringify([target, route, orEmpty, withHistory]);
    const existing = this.#observations.get(key);
    if (existing) return existing(listener);

    const listeners = new Set<WorkListener>();
    let pending = false;
    let dirty = false;
    const refresh = () => {
      dirty = true;
      if (pending) return;
      pending = true;
      queueMicrotask(async () => {
        try {
          while (dirty && listeners.size) {
            dirty = false;
            const result = await this.#read(scope, route, orEmpty, withHistory).then(
              (value) => ({ value }),
              (error: unknown) => ({
                error: error instanceof Error ? error.message : String(error),
              }),
            );
            if (!dirty) for (const accept of listeners) accept(result);
          }
        } finally {
          pending = false;
        }
      });
    };
    const stop = this.subscribe((event) => {
      if (event.route === route && workKey(event.scope) === target) refresh();
    });
    const attach = (receive: WorkListener) => {
      const accept: WorkListener = (value) => receive(value);
      listeners.add(accept);
      refresh();
      return () => {
        if (listeners.delete(accept) && !listeners.size) {
          this.#observations.delete(key);
          stop();
        }
      };
    };
    this.#observations.set(key, attach);
    return attach(listener);
  }

  /** Invalidation events only: no Work body is acquired. */
  subscribe(listener: (event: RouteWorkspaceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * A core Work fact the host observed (a write that did not pass this door, such as the journal's
   * retirement): announced on the write tail like the door's own writes.
   */
  changed(scope: WorkKey, revision: number): Promise<void> {
    return this.#serialized(async () => this.#announce(scope, revision));
  }

  /**
   * The stored Work, decoded whole under the route's schema; Work that no longer decodes reads as
   * absent and stays as stored until the next save replaces it (the owner's 2026-12-01 ruling).
   */
  #load(
    scope: WorkKey,
    spec: RouteStateSpec<z.ZodType>,
    create?: boolean,
  ): Promise<RouteEnvelope<unknown> | null>;
  async #load(
    scope: WorkKey,
    spec: RouteStateSpec<z.ZodType>,
    create = true,
  ): Promise<RouteEnvelope<unknown> | null> {
    await this.ready;
    const stored = await this.options.run(
      this.options.workRead.get(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const doc = stored.revision > 0 ? decodeStored(spec, stored.doc) : undefined;
    if (doc === undefined) return create ? emptyEnvelope(spec, stored.revision) : null;
    return {
      version: ENVELOPE_VERSION,
      schemaVersion: spec.schemaVersion ?? 1,
      revision: stored.revision,
      doc,
    };
  }

  /**
   * Move every route's Work in one store commit, then run the shell commit inside the same Work
   * turn. A retry sees already moved rows. An occupied destination refuses the whole Save As
   * before any Work is blocked, and the refusal is held until a Work write changes the store.
   */
  applyDocumentLineage(moves: readonly LineageWorkMove[], publish: () => void): Promise<void> {
    const held = canonicalRouteInput(moves);
    return this.#serialized(async () => {
      const refusal = this.#heldLineage.get(held);
      if (refusal) throw refusal;
      await this.ready;
      const { run, workRead, workWrite } = this.options;
      const saved = await run(workRead.list);
      if (saved.truncated)
        throw Error(
          "Work inventory is incomplete. Retry Save As lineage after repairing the store.",
        );
      // Every stored row, by address: a destination is occupied by any Work, readable or not.
      const stored = new Map(saved.records.map((row) => [row.address, row.revision]));
      const routes = this.#documentRoutes(saved.records.map((row) => row.route));
      // An event this store already landed (its install threw, the host may have restarted) is
      // done; a different event naming the same pair is its own move (WorkCommit.tla landed).
      const landed = new Set(await run(workRead.landedMoves));
      const pending = moves.filter(({ id }) => !landed.has(id));
      const moving: WorkMove[] = [];
      const conflicts: string[] = [];
      for (const route of routes) {
        // Each route walks its own Work through the hops against the store as it stands: a hop
        // into a key holding other Work of this route conflicts, even if a later hop returns.
        const at = (key: DocumentKey) => workKey(bindWork(route, key));
        // Where each walker stands -> the source it left and the revision it carries.
        const walkers = new Map<string, { source: string; revision: number }>();
        const left = new Set<string>(); // sources a walker has vacated
        for (const { from, to } of pending) {
          let walker = walkers.get(at(from));
          if (walker) walkers.delete(at(from));
          else if (!left.has(at(from))) {
            const revision = stored.get(at(from));
            if (revision === undefined) continue;
            walker = { source: at(from), revision };
          } else continue;
          left.add(walker.source);
          if (walkers.has(at(to)) || (!left.has(at(to)) && stored.has(at(to))))
            conflicts.push(route);
          walkers.set(at(to), walker);
        }
        for (const [toAddress, { source, revision }] of walkers)
          if (toAddress !== source)
            moving.push({ route, fromAddress: source, toAddress, expectedRevision: revision });
      }
      const occupied = [...new Set(conflicts)];
      if (occupied.length) {
        const error = new SaveAsOccupied(occupied);
        this.#heldLineage.set(held, error);
        throw error;
      }
      this.#lineageBlocked = true;
      try {
        const lineages = pending.map(({ id }) => id);
        if (moving.length && !(await run(workWrite.move({ lineages, moves: moving })))) {
          const now = new Set((await run(workRead.list)).records.map((row) => row.address));
          const raced = moving.filter(({ toAddress }) => now.has(toAddress)).map((m) => m.route);
          if (!raced.length)
            throw Error("Work changed during Save As lineage. Retry the roster ingest.");
          const error = new SaveAsOccupied([...new Set(raced)]);
          this.#heldLineage.set(held, error);
          throw error;
        }
        publish();
        for (const { id } of moves) await run(workWrite.settleMove(id));
      } finally {
        this.#lineageBlocked = false;
      }
    }, true);
  }

  #announce(scope: WorkKey, revision: number): void {
    const event: RouteWorkspaceEvent = {
      type: "route_workspace",
      scope,
      route: scope.route,
      revision,
    };
    this.#heldLineage.clear();
    for (const listener of this.#listeners) {
      try {
        listener(structuredClone(event));
      } catch (error) {
        console.error("Work publication listener failed", error);
      }
    }
  }

  #serialized<T>(work: () => Promise<T>, lineage = false): Promise<T> {
    const run = this.#tail.then(() => {
      if (this.#lineageBlocked && !lineage)
        throw Error("Work is waiting for Save As lineage to finish.");
      return work();
    });
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** The ack of the edit that produced `revision`; core always retains the latest edit. */
function ackAt(acks: readonly WorkWriteAck[], revision: number): WorkWriteAck {
  const ack = acks.findLast((entry) => entry.revision === revision);
  if (!ack) throw Error(`Work history holds no edit at r${revision}`);
  return ack;
}

/** An empty Work at `revision` (absent, or stored Work that no longer decodes, which a save replaces). */
function emptyEnvelope(
  spec: RouteStateSpec<z.ZodType>,
  revision = 0,
): RouteEnvelope<unknown> | null {
  const empty = spec.schema.safeParse({});
  // Absent Work stays absent when its schema supplies no default; never invent required values.
  if (!empty.success) return null;
  return {
    version: ENVELOPE_VERSION,
    schemaVersion: spec.schemaVersion ?? 1,
    revision,
    doc: empty.data,
  };
}

/** Why a document cannot be stored as this route's Work: the whole-document decode, and every
 * staged row carrying its caller stamp. Core runs this inside every put (`WorkRoutes.check`). */
function storedProblem(spec: RouteStateSpec<z.ZodType>, doc: unknown): string | null {
  const schema = spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;
  const parsed = schema.safeParse(doc);
  if (!parsed.success) return z.prettifyError(parsed.error);
  return stagedRows(spec.route, doc).some((row) => row.by == null)
    ? "Staged Work has no caller stamp"
    : null;
}

/** The stored document decoded under the route's schema, or undefined when it no longer decodes. */
function decodeStored(spec: RouteStateSpec<z.ZodType>, doc: unknown): unknown {
  if (storedProblem(spec, doc)) return undefined;
  const schema = spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;
  return schema.parse(doc);
}

/**
 * The staged rows of a stored record, read by structure alone (any object holding an `edit` rung
 * with a value), so a record no schema decodes is still listed. `source` and `ref` are whatever
 * text the rung or its value states, `by` the host's stamp; an unstamped row reports none, never an invented one.
 */
function stagedRows(route: string, raw: unknown) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const text = (edit: Record<string, unknown>, key: string) =>
    [edit[key], record(edit.value) ? edit.value[key] : undefined].find(
      (v): v is string => typeof v === "string" && v !== "",
    ) ?? null;
  const walk = (
    node: unknown,
    path: string[],
  ): {
    work: string;
    segment: string;
    row: string;
    by: string | null;
    source: string | null;
    ref: string | null;
  }[] => {
    if (!record(node)) return [];
    const edit = node.edit;
    const [segment, ...rest] = path;
    if (
      segment !== undefined &&
      record(edit) &&
      (Object.hasOwn(edit, "value") || edit.delete === true)
    )
      return [
        {
          work: route,
          segment,
          row: rest.join("/") || segment,
          by: typeof edit.by === "string" ? edit.by : null,
          source: text(edit, "source"),
          ref: text(edit, "ref"),
        },
      ];
    return Object.entries(node).flatMap(([key, value]) => walk(value, [...path, key]));
  };
  return walk(raw, []);
}

function toJsonSchema(schema: z.ZodType): unknown {
  return z.toJSONSchema(schema);
}

function unknownRoute(route: string): RouteStateWriteResult {
  return {
    ok: false,
    kind: "error",
    error: `unknown route '${route}'`,
    hint: "list the registered routes before addressing one.",
  };
}
