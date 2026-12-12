import type { HostWorkRegistration } from "@pe/host-contracts/agent";
import type { SheetSlotData } from "@pe/host-contracts/agent/slots";
import {
  bindWork,
  isFileWorkRoute,
  workCounts,
  workHandle,
  workKey,
  parseWorkKey,
  type WorkHandle,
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
  type Caller,
  type WorkAuthor,
  type ShellTimelineActor,
  type RouteEnvelope,
  type RouteStatePatch,
  type RouteStateWriteResult,
  type WorkEdit,
  type WorkWrite,
  type WorkWriteAck,
  HISTORY_META_MAX_BYTES,
  type HistoryMetaRefusalCode,
} from "@pe/host-contracts/agent";
import type { RouteStateSpec } from "@pe/host-contracts/agent";
import { z } from "zod";
import type {
  WorkAdmission,
  WorkFeedFailure,
} from "../../host-contracts/src/agent/work-journal-door.ts";
import { Demand, type DemandValue } from "./demand.ts";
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

/** The admitted request identity a door write runs under; the store re-admits it as a `Writer`. */
export interface WorkWriter {
  readonly requestId: string;
  readonly caller: Caller;
  readonly readOnly: boolean;
}
export type WorkStoreWrite =
  | { readonly ok: true; readonly doc: unknown; readonly revision: number }
  | {
      readonly ok: false;
      readonly problem: string;
      readonly message: string;
      readonly status: number;
    };
/** One Save As rekey of one route's Work, compared against the source revision the door read. */
export type WorkStoreMove = Readonly<{
  route: string;
  fromAddress: string;
  toAddress: string;
  expectedRevision: number;
}>;
/**
 * The core Work owner (`WorkRead`/`WorkWrite` over `work-rows.ts`) as the door sees it. The door
 * holds no Work: every read is a fresh read and every write one core transaction.
 */
export interface WorkStore {
  /** The stored Work; revision 0 and doc null when absent (or under another schema stamp). */
  read(key: WorkKey): Promise<{ doc: unknown; revision: number }>;
  history(key: WorkKey): Promise<readonly WorkEdit[]>;
  put(
    key: WorkKey,
    update: {
      doc: unknown;
      expectedRevision: number;
      kind: "apply" | "publish";
      press?: string | null;
      label?: string;
      meta?: unknown;
      receipt?: string;
    },
    writer: WorkWriter,
  ): Promise<WorkStoreWrite>;
  restore(
    key: WorkKey,
    options: { restoreOf: number; expectedRevision: number },
    writer: WorkWriter,
  ): Promise<WorkStoreWrite>;
  /** Every stored Work, unvalidated; `current` is false under another schema stamp. */
  list(): Promise<{
    records: readonly {
      route: string;
      address: string;
      revision: number;
      doc: unknown;
      current: boolean;
    }[];
    truncated: boolean;
  }>;
  /** Every route's rekey and its lineage events land together, or nothing moves. */
  move(input: { lineages: readonly string[]; moves: readonly WorkStoreMove[] }): Promise<boolean>;
  landedMoves(): Promise<readonly string[]>;
  settleMove(lineage: string): Promise<void>;
  retireRoutes(routes: readonly string[]): Promise<void>;
  /** The route registry's rules, run inside every core put (`WorkRoutes`). */
  register(
    route: string,
    rules: { check: (doc: unknown) => string | null; schemaVersion: number },
  ): () => void;
}

/** Every action receipt the host holds, read fresh on each call. */
export type TimelineReceipts = () => Promise<readonly ActionStatus[]>;
/** Feed values waiting on capture before it stops as truncated (K4). */
const FEED_CAPTURE_BACKLOG = 256;
export type WorkReadView = "read" | "raw" | "view";
/** The admitted feed's two shapes: the view with history (`work`), or the snapshot acks follow (`work-acks`). */
export type WorkFeedShape = "work" | "work-acks";
/** One Work read as it starts: the exact request a host consumer reserves its occurrence for. */
export type WorkReadRequest =
  | { readonly kind: "read"; readonly key: WorkKey; readonly view: WorkReadView }
  | {
      readonly kind: "feed";
      readonly key: WorkKey;
      readonly admission: WorkAdmission;
      readonly shape: WorkFeedShape;
    };
/**
 * An opaque per-attempt token the host mints when a read begins. Runtime never looks inside it; it
 * only carries it through the queue back into that same host's hooks, which validate it by class.
 */
export abstract class WorkCarriage {
  declare private readonly workCarriage: never;
}
export type WorkReadBegin =
  | { readonly ok: true; readonly carriage: WorkCarriage | undefined }
  | { readonly ok: false; readonly error: unknown };
/** A request's explicit Work carriage: begun synchronously at read start, before any queue. */
export interface WorkReadContext {
  begin(request: WorkReadRequest): WorkReadBegin;
}
/** A recorded Work read source (ADR 0031): each canonical read as recorded, or a typed rejection. */
export interface WorkReadSource {
  /** Refuses (`ok: false`) before any access when the read cannot be served historically. */
  begin(request: WorkReadRequest, context: WorkReadContext | undefined): WorkReadBegin;
  read(key: WorkKey, view: WorkReadView, carriage: WorkCarriage | undefined): Promise<unknown>;
  feed(
    key: WorkKey,
    admission: WorkAdmission,
    shape: WorkFeedShape,
    carriage: WorkCarriage | undefined,
  ): Promise<unknown>;
}
/** Live capture of the value about to be delivered. The host adapter truncates on its own capture loss
 * (K4); a rejection here is a port fault: it fails that read and ends an admitted feed. */
export interface WorkReadCapture {
  /** A capture that cannot begin leaves this read uncaptured; the live read is unchanged (K4). */
  begin(request: WorkReadRequest, context: WorkReadContext | undefined): WorkReadBegin;
  read(
    key: WorkKey,
    view: WorkReadView,
    value: unknown,
    carriage: WorkCarriage | undefined,
  ): Promise<void>;
  /** A live body read that failed after admission; the caller still receives the original error. */
  readFailed(
    key: WorkKey,
    view: WorkReadView,
    error: unknown,
    carriage: WorkCarriage | undefined,
  ): Promise<void>;
  feedFailed(
    key: WorkKey,
    admission: WorkAdmission,
    shape: WorkFeedShape,
    error: unknown,
    carriage: WorkCarriage | undefined,
  ): Promise<void>;
  /** Stops capture as truncated now, in memory; the promise is only its best-effort persistence. */
  stop(reason: "backlog"): Promise<void>;
  feed(
    key: WorkKey,
    admission: WorkAdmission,
    shape: WorkFeedShape,
    value: unknown,
    carriage: WorkCarriage | undefined,
  ): Promise<void>;
}
export type RouteWorkspaceOptions = {
  registrations: readonly RouteWorkspaceRegistration[];
  /** Root-fixed source policy, checked before reads or writes at a mutation boundary. */
  authorizeMutation?: (verb: "edit" | "undo" | "redo" | "publish" | "retire") => void;
} & (
  | { store: WorkStore; capture?: WorkReadCapture; recorded?: never }
  /** Historical: reads come only from the source; there is no store to migrate, carry over or write. */
  | { recorded: WorkReadSource; store?: never; capture?: never }
);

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
const actorOf = (writer: WorkWriter): ShellTimelineActor =>
  shellTimelineActor(
    writer.caller.kind === "page" && writer.caller.initiator
      ? writer.caller.initiator
      : writer.caller,
  );

/**
 * The stateless Work door over the core owner (`WorkStore`): it validates, stamps, admits and
 * announces; it holds no Work and no history. Its write tail only orders announcements and Save As.
 */
export class RouteWorkspace {
  readonly #registry = new Map<string, RouteWorkspaceRegistration>();
  #tail = Promise.resolve();
  #lineageBlocked = false;
  /** An occupied-destination refusal, held until a Work write changes the store. */
  readonly #heldLineage = new Map<string, SaveAsOccupied>();
  readonly #listeners = new Set<(event: RouteWorkspaceEvent) => void>();
  readonly #reads = new Demand();
  readonly #acceptedListeners = new Map<string, Set<(ack: WorkWriteAck) => void>>();
  /** The last revision whose ack each observed Work's accepted listeners received. */
  readonly #delivered = new Map<string, number>();

  #authorize(verb: Parameters<NonNullable<RouteWorkspaceOptions["authorizeMutation"]>>[0]) {
    // The injected policy speaks first, so its typed historical refusal wins; the store-less guard remains.
    this.options.authorizeMutation?.(verb);
    if (this.options.recorded) throw Error(`A recorded workspace refuses Work ${verb}`);
  }
  get #store(): WorkStore {
    if (!this.options.store) throw Error("A recorded workspace has no Work store");
    return this.options.store;
  }
  /** A recorded value is served only as the Work it was requested for. */
  async #recorded(scope: WorkKey, view: WorkReadView, context: WorkReadContext | undefined) {
    const source = this.options.recorded!;
    const begun = source.begin({ kind: "read", key: scope, view }, context);
    if (!begun.ok) throw begun.error;
    return {
      value: this.#requested(scope, await source.read(scope, view, begun.carriage)),
      carriage: begun.carriage,
    };
  }
  #requested<A>(scope: WorkKey, value: A): A {
    const handle = (value as { handle?: { key?: WorkKey } } | null)?.handle;
    if (value !== null && (!handle?.key || workKey(handle.key) !== workKey(scope)))
      throw Error(`Recorded Work belongs to another key than ${workKey(scope)}`);
    return value;
  }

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
    if (!this.options.store) return;
    const retired = new Set(specs.flatMap((spec) => spec.retired ?? []));
    if (!retired.size) return;
    for (const route of retired)
      if (this.#registry.has(route))
        throw Error(`Retired Work route is still registered: ${route}`);
    await this.options.store.retireRoutes([...retired]);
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
    const unregister = this.options.store?.register(route, {
      check: (doc) => storedProblem(registration.spec, doc),
      schemaVersion: stamp,
    });
    return () => {
      if (this.#registry.get(route) !== registration) return;
      this.#registry.delete(route);
      unregister?.();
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

  requiresAdmission(_workRoute: string): boolean {
    return false;
  }

  async admitFeed(_key: WorkKey, _admission: WorkAdmission): Promise<WorkFeedFailure | null> {
    return null;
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
      if (this.options.recorded)
        return { works: [], unreadable: 0, truncated: false, available: false };
      const census = await this.#store.list();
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
  async read(scope: WorkKey, route: string, context?: WorkReadContext) {
    return (
      await this.#captured(scope, "read", context, () =>
        this.#read(scope, route, false, false, context),
      )
    ).value;
  }
  /**
   * Live capture records exactly the value delivered, a null "no Work" included, before it is
   * returned. A failed body read is offered to capture, then its original error is rethrown.
   */
  async #captured<A>(
    scope: WorkKey,
    view: WorkReadView,
    context: WorkReadContext | undefined,
    live: () => Promise<A>,
  ): Promise<{ value: A; carriage: WorkCarriage | undefined }> {
    if (this.options.recorded)
      return this.#recorded(scope, view, context) as Promise<{
        value: A;
        carriage: WorkCarriage | undefined;
      }>;
    const capture = this.options.capture;
    if (!capture) return { value: await live(), carriage: undefined };
    // Begun at read start, before the live thunk is queued; a failed begin reads uncaptured.
    const begun = capture.begin({ kind: "read", key: scope, view }, context);
    const carriage = begun.ok ? begun.carriage : undefined;
    let value: A;
    try {
      value = await live();
    } catch (error) {
      // The original error wins; a capture port fault on this path cannot replace it.
      await capture.readFailed(scope, view, error, carriage).catch(() => undefined);
      throw error;
    }
    await capture.read(scope, view, value, carriage);
    return { value, carriage };
  }

  /** Saved Work without view metadata, upgraded and validated through the same door as reads.
   * Null when no readable Work exists. Retained under the C402/K4 capture fence. */
  async readRaw(
    scope: WorkKey,
    route: string,
    context?: WorkReadContext,
  ): Promise<{ doc: unknown; revision: number; handle: WorkHandle } | null> {
    const spec = this.#registry.get(route)?.spec;
    if (!spec) return null;
    return (
      await this.#captured(scope, "raw", context, async () => {
        const envelope = await this.#serialized(() => this.#load(scope, spec, false));
        if (!envelope) return null;
        const { doc, revision } = envelope;
        return { doc, revision, handle: workHandle(scope, revision) };
      })
    ).value;
  }

  /** Internal inspection/reconciliation only: never begins a capture or serves a recording. */
  async viewUncaptured(scope: WorkKey, route: string) {
    if (this.options.recorded) throw Error("Uncaptured Work inspection cannot serve a recording");
    return this.#read(scope, route, true, true);
  }

  /**
   * The current stored Work without a capture, for host-owned retirement and post-write readback.
   * Semantic command and graph inputs use read with their context.
   */
  async readUncaptured(scope: WorkKey, route: string) {
    if (this.options.recorded) throw Error("Uncaptured Work inspection cannot serve a recording");
    return this.#read(scope, route, false);
  }

  /**
   * A reader's view of the route: absent Work uses schema defaults at r0 when available.
   * Without defaults it stays absent; no required authored value is invented.
   */
  async view(scope: WorkKey, route: string, context?: WorkReadContext) {
    return (
      await this.#captured(scope, "view", context, () =>
        this.#read(scope, route, true, false, context),
      )
    ).value;
  }

  async #read(
    scope: WorkKey,
    route: string,
    orEmpty: boolean,
    withHistory = false,
    context?: WorkReadContext,
  ) {
    const registration = this.#registry.get(route);
    if (!registration) return null;
    const { spec } = registration;
    if (this.options.recorded) {
      // A recorded history is the admitted feed's, bound with its admission; never a view plus guesses.
      if (withHistory)
        throw Error("A recorded Work feed is served only through observeAdmittedFeed");
      return (await this.#recorded(scope, orEmpty ? "view" : "read", context)).value as Awaited<
        ReturnType<typeof live>
      >;
    }
    const live = () =>
      this.#serialized(async () => {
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
    return live();
  }

  /**
   * The untrusted write envelope has no authorship field: the admitted writer is the author. Only a
   * person or Pea edits shared Work (a Page edits for its initiator).
   */
  write(
    scope: WorkKey,
    route: string,
    writer: WorkWriter,
    input: WorkWrite,
    receipts?: TimelineReceipts,
  ) {
    this.#authorize("edit");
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
    writer: WorkWriter,
    patches: RouteStatePatch[],
    expectedRevision: number,
    receiptId?: string,
  ) {
    this.#authorize("publish");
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
    writer: WorkWriter,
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
      let written: WorkStoreWrite;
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
        written = await this.#store.restore(
          scope,
          { restoreOf: recorded.revision, expectedRevision },
          writer,
        );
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
        written = await this.#store.put(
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
      if (!written.ok)
        return refuse(
          "refused",
          written.message,
          "Re-read Work before retrying.",
          written.problem === "work.stale" ? "stale_revision" : undefined,
        );
      const { acks } = await this.#history(scope, written.revision);
      await this.#announce(scope, written.revision);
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
    const edits = await this.#store.history(scope);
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
    if (this.options.recorded) throw Error("A recorded workspace has no Timeline");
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
    writer: WorkWriter,
    direction: "undo" | "redo",
    expected: StepRef,
    /** Read once here to choose the step, and again inside each restore's write boundary. */
    receipts: TimelineReceipts,
  ): Promise<RouteStateWriteResult> {
    this.#authorize(direction);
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
    writer: WorkWriter,
    receiptId?: string,
  ): Promise<RouteStateWriteResult> {
    this.#authorize("publish");
    const by = workAuthorOf(actorOf(writer));
    const input = this.validateSeed(scope, seed);
    const registration = this.#registry.get(scope.route);
    if (!registration) throw Error(`Unknown Work route ${scope.route}`);
    const doc = registration.spec.schema.parse(stampChanges(input, undefined, by, 0));
    return this.#serialized(async () => {
      const written = await this.#store.put(
        scope,
        {
          doc,
          expectedRevision: 0,
          kind: "publish",
          ...(receiptId !== undefined && { receipt: receiptId }),
        },
        writer,
      );
      if (!written.ok)
        return written.problem === "work.stale"
          ? refuse("refused", "Work already exists", "Open the existing Work.")
          : refuse("refused", written.message, "Re-read Work before retrying.");
      const { acks } = await this.#history(scope, written.revision);
      await this.#announce(scope, written.revision);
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
    listener: (
      value: DemandValue<Awaited<ReturnType<RouteWorkspace["read"]>>>,
      carriage?: WorkCarriage,
    ) => void,
    orEmpty = false,
    withHistory = false,
    context?: WorkReadContext,
  ): () => void {
    const key = `${workKey(scope)}\0${route}\0${orEmpty}\0${withHistory}`;
    const read = () => this.#read(scope, route, orEmpty, withHistory, context);
    const subscribe = (notify: () => void) =>
      this.subscribeUncaptured((event) => {
        if (event.route === route && workKey(event.scope) === workKey(scope)) notify();
      });
    if (!context || withHistory) return this.#reads.observe(key, read, subscribe, listener);
    // A consumer's acquisition carries its own attempt through capture and mark publication.
    return new Demand().observe(
      key,
      () => this.#captured(scope, orEmpty ? "view" : "read", context, read),
      subscribe,
      (result) =>
        "error" in result
          ? listener(result)
          : listener({ value: result.value.value }, result.value.carriage),
    );
  }

  /** Invalidation events only: no Work body is acquired and no capture begins. */
  subscribeUncaptured(listener: (event: RouteWorkspaceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Hydration and subscription share the write tail; restart replay has no arrival gap. */
  observeAccepted(
    scope: WorkKey,
    listener: (ack: WorkWriteAck) => void,
    failed: (error: unknown) => void = (error) => {
      throw error;
    },
    replay = true,
  ): () => void {
    // A recording has no accepted writes after its point: no ack is ever invented.
    if (this.options.recorded) return () => {};
    const key = workKey(scope);
    let disposed = false;
    void this.#serialized(async () => {
      const spec = this.#registry.get(scope.route)?.spec;
      if (!spec || disposed) return;
      const envelope = await this.#load(scope, spec, false);
      const acks = await this.#flush(scope);
      if (disposed) return;
      if (replay && envelope)
        for (const ack of acks) listener({ ...structuredClone(ack), replay: true });
      const listeners = this.#acceptedListeners.get(key) ?? new Set();
      this.#acceptedListeners.set(key, listeners);
      listeners.add(listener);
    }).catch((error) => {
      if (!disposed) failed(error);
    });
    return () => {
      disposed = true;
      const listeners = this.#acceptedListeners.get(key);
      listeners?.delete(listener);
      if (!listeners?.size) this.#acceptedListeners.delete(key);
    };
  }

  /** Install the live listener and acquire snapshot/history on the same write tail. */
  observeFeed(
    scope: WorkKey,
    snapshot: (value: unknown) => void,
    listener: (ack: WorkWriteAck) => void,
    failed: (error: unknown) => void,
    orEmpty = false,
  ): () => void {
    if (this.options.recorded) {
      failed(Error("A recorded Work feed is served only through observeAdmittedFeed"));
      return () => {};
    }
    const key = workKey(scope);
    let disposed = false;
    let state: "absent" | "hydrating" | "ready" = "absent";
    const acquire = async () => {
      const spec = this.#registry.get(scope.route)?.spec;
      if (disposed) return;
      if (!spec) {
        failed({
          kind: "failed",
          code: "WorkRouteUnregistered",
          message: "route no longer registered",
        } satisfies WorkFeedFailure);
        return;
      }
      const envelope = await this.#load(scope, spec, orEmpty);
      if (disposed) return;
      if (!envelope) {
        state = "absent";
        snapshot(null);
        return;
      }
      state = "ready";
      snapshot({
        doc: structuredClone(envelope.doc),
        revision: envelope.revision,
        handle: workHandle(scope, envelope.revision),
        history: await this.#history(scope, envelope.revision),
      });
    };
    const fail = (error: unknown) => {
      if (!disposed) failed(error);
    };
    const accepted = (ack: WorkWriteAck) => {
      if (disposed) return;
      if (state === "ready") {
        listener(ack);
        return;
      }
      if (state === "hydrating") return; // The queued snapshot includes these accepted writes.
      state = "hydrating";
      void this.#serialized(acquire).catch(fail);
    };
    void this.#serialized(async () => {
      if (disposed) return;
      await this.#flush(scope);
      const listeners = this.#acceptedListeners.get(key) ?? new Set();
      this.#acceptedListeners.set(key, listeners);
      listeners.add(accepted);
      await acquire();
    }).catch(fail);
    return () => {
      disposed = true;
      const listeners = this.#acceptedListeners.get(key);
      listeners?.delete(accepted);
      if (!listeners?.size) this.#acceptedListeners.delete(key);
    };
  }

  /**
   * The admitted Work feed, for a caller that has already admitted it. Its acquisition is admitted
   * again after any asynchronous capture or replay, so a replacement or retirement meanwhile refuses.
   * A recording delivers its bound snapshot once and no acks. Live capture records each delivered
   * value under its exact admission. Past the history limit of frames or acks waiting on it, capture
   * stops as truncated and the same feed continues in order, uncaptured (K4). A capture port fault
   * or an admission failure is terminal: reported once, then detached.
   */
  observeAdmittedFeed(
    scope: WorkKey,
    admission: WorkAdmission,
    shape: WorkFeedShape,
    /** Each delivery carries the exact token its acquisition began with; none once uncaptured. */
    deliver: (value: DemandValue<unknown>, carriage?: WorkCarriage) => void,
    ack: (ack: WorkWriteAck) => void,
    failed: (error: unknown) => void,
    context?: WorkReadContext,
  ): () => void {
    const { recorded, capture } = this.options;
    const orEmpty = false;
    const request = { kind: "feed", key: scope, admission, shape } as const;
    if (!recorded && !capture)
      return shape === "work"
        ? this.observe(scope, scope.route, deliver, orEmpty, true)
        : this.observeFeed(scope, (value) => deliver({ value }), ack, failed, orEmpty);
    let closed = false;
    let stop = () => {};
    const close = () => {
      closed = true;
      stop();
    };
    const end = (error: unknown) => {
      if (closed) return;
      close();
      failed(error);
    };
    const limit = FEED_CAPTURE_BACKLOG;
    /** Records (or replays) one value and re-admits it; resolves undefined once the feed has ended. */
    const acquire = async (value: Promise<unknown>) => {
      try {
        const settled = await value;
        const failure = await this.admitFeed(scope, admission);
        if (failure) throw failure;
        return closed ? undefined : { value: settled };
      } catch (error) {
        end(error);
      }
    };
    if (recorded) {
      // Begun before the recorded acquisition is constructed; a refusal touches no source.
      const begun = recorded.begin(request, context);
      void acquire(
        begun.ok
          ? recorded
              .feed(scope, admission, shape, begun.carriage)
              .then((value) => this.#requested(scope, value))
          : Promise.reject(begun.error),
      ).then((got) => got && deliver(got, begun.ok ? begun.carriage : undefined));
      return close;
    }
    // A failed acquisition is offered to capture first; the original failure is what follows.
    const lost = (error: unknown, carriage: WorkCarriage | undefined) =>
      capture!.feedFailed(scope, admission, shape, error, carriage).catch(() => undefined);
    let capturing = true;
    let pending = 0;
    let fellBack!: () => void;
    const fallback = new Promise<void>((resolve) => (fellBack = resolve));
    // One capture at a time; this chain also owns the backlog marker's persistence.
    let captures: Promise<unknown> = Promise.resolve();
    /** Past the bound (K4), capture stops as truncated and every waiting value proceeds uncaptured. */
    const overflow = () => {
      if (!capturing) return;
      capturing = false;
      const persisted = capture!.stop("backlog").catch(() => undefined);
      captures = captures.then(() => persisted);
      fellBack();
    };
    /**
     * Resolves to this value's begun token once it is recorded, or as soon as capture stops; a late
     * completion loses. A value that never began (uncaptured) resolves to undefined.
     */
    const captured = (
      record: (carriage: WorkCarriage | undefined) => Promise<unknown>,
    ): Promise<WorkCarriage | undefined> => {
      if (!capturing) return Promise.resolve(undefined);
      if (++pending > limit) return Promise.resolve(void overflow());
      // Each owner value begins its own attempt here, before the capture queue; after the
      // fallback nothing is captured, so nothing begins.
      const begun = capture!.begin(request, context);
      const carriage = begun.ok ? begun.carriage : undefined;
      const done = captures
        .then(() => (capturing ? record(carriage) : undefined))
        .finally(() => pending--);
      captures = done.catch(() => undefined);
      return Promise.race([done, fallback]).then(() => carriage);
    };
    if (shape === "work") {
      // One delivery chain keeps observation order, captured or not.
      let deliveries = Promise.resolve();
      stop = this.observe(
        scope,
        scope.route,
        (value) => {
          if (closed) return;
          const begun = captured((carriage) =>
            "error" in value
              ? lost(value.error, carriage)
              : capture!.feed(scope, admission, shape, value.value, carriage),
          );
          const ready =
            "error" in value ? begun.then(() => value) : acquire(begun.then(() => value.value));
          deliveries = deliveries
            .then(async () => {
              const [got, carriage] = await Promise.all([ready, begun]);
              if (got && !closed) deliver(got, carriage);
            })
            .catch(end);
        },
        orEmpty,
        true,
      );
    } else {
      let held: WorkWriteAck[] | null = [];
      stop = this.observeFeed(
        scope,
        (snapshot) => {
          const begun = captured((carriage) =>
            capture!.feed(scope, admission, shape, snapshot, carriage),
          );
          void Promise.all([acquire(begun.then(() => snapshot)), begun])
            .then(([got, carriage]) => {
              if (!got) return;
              deliver(got, carriage);
              for (const write of held ?? []) ack(write);
              held = null;
            })
            .catch(end);
        },
        (write) => {
          if (closed) return;
          if (!held) return ack(write);
          if (held.push(write) > limit) overflow();
        },
        (error) => void captured((carriage) => lost(error, carriage)).then(() => end(error)),
        orEmpty,
      );
    }
    if (closed) stop(); // a synchronous failure ended the feed before its subscription was known
    return close;
  }

  #accept(write: WorkWriteAck) {
    for (const listener of this.#acceptedListeners.get(workKey(write.key)) ?? []) {
      try {
        listener(structuredClone(write));
      } catch (error) {
        console.error("Work accepted listener failed", error);
      }
    }
  }

  /**
   * Delivers each accepted ack past what this Work's listeners last received, oldest first, and
   * returns the Work's acks. Runs on the write tail, so a listener added after it misses nothing.
   */
  async #flush(scope: WorkKey): Promise<WorkWriteAck[]> {
    const key = workKey(scope);
    const { acks } = await this.#history(scope, 0);
    const since = this.#delivered.get(key) ?? Number.POSITIVE_INFINITY;
    for (const ack of acks) if (ack.revision > since) this.#accept(ack);
    this.#delivered.set(key, acks.at(-1)?.revision ?? 0);
    return acks;
  }

  /** A Work changed: its accepted listeners receive the new acks, and readers re-read it. */
  async #announce(scope: WorkKey, revision: number): Promise<void> {
    if (this.#acceptedListeners.get(workKey(scope))?.size) await this.#flush(scope);
    else this.#delivered.delete(workKey(scope));
    await this.#publish({ type: "route_workspace", scope, route: scope.route, revision });
  }

  /**
   * A core Work fact the host observed (a write that did not pass this door, such as the journal's
   * retirement): announced on the write tail like the door's own writes.
   */
  changed(scope: WorkKey, revision: number): Promise<void> {
    if (this.options.recorded) return Promise.resolve();
    return this.#serialized(() => this.#announce(scope, revision));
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
    const stored = await this.#store.read(scope);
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
      const store = this.#store;
      const saved = await store.list();
      if (saved.truncated)
        throw Error(
          "Work inventory is incomplete. Retry Save As lineage after repairing the store.",
        );
      // Every stored row, by address: a destination is occupied by any Work, readable or not.
      const stored = new Map(saved.records.map((row) => [row.address, row.revision]));
      const routes = this.#documentRoutes(saved.records.map((row) => row.route));
      // An event this store already landed (its install threw, the host may have restarted) is
      // done; a different event naming the same pair is its own move (WorkCommit.tla landed).
      const landed = new Set(await store.landedMoves());
      const pending = moves.filter(({ id }) => !landed.has(id));
      const moving: WorkStoreMove[] = [];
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
        if (moving.length && !(await store.move({ lineages, moves: moving }))) {
          const now = new Set((await store.list()).records.map((row) => row.address));
          const raced = moving.filter(({ toAddress }) => now.has(toAddress)).map((m) => m.route);
          if (!raced.length)
            throw Error("Work changed during Save As lineage. Retry the roster ingest.");
          const error = new SaveAsOccupied([...new Set(raced)]);
          this.#heldLineage.set(held, error);
          throw error;
        }
        publish();
        for (const { id } of moves) await store.settleMove(id);
      } finally {
        this.#lineageBlocked = false;
      }
    }, true);
  }

  async #publish(event: RouteWorkspaceEvent): Promise<void> {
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
