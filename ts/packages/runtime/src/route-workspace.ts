import * as Agent from "@pe/host-contracts/agent";

import {
  isRecord,
  message,
  workWriteSchema,
  type RouteStatePatch,
  type RouteStateSpec,
  type WorkEdit,
  type WorkKey,
  type WorkWriteAck,
} from "@pe/host-contracts/agent/route-state";
import type { SheetSlotData } from "@pe/host-contracts/agent/slots";
import type { Writer } from "@pe/host-core/identity";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import type {
  WorkWrite as CoreWorkWrite,
  WorkMove,
  WorkRead,
  WorkRoutes,
} from "@pe/host-core/services";
import { Effect } from "effect";
import { z } from "zod";

import {
  projectWorks,
  sameStep,
  timelineJournal,
  type TimelinePart,
  type TimelineWork,
} from "./work-timeline.ts";

interface RouteEnvelope<D> {
  version: 1;
  schemaVersion?: number;
  revision: number;
  doc: D;
}

type RouteLanded<D> = {
  ok: true;
  envelope: RouteEnvelope<D>;
  changed: boolean;
};

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function applyPatches<S extends z.ZodType>(
  spec: RouteStateSpec<S>,
  envelope: RouteEnvelope<unknown>,
  by: Agent.WorkAuthor,
  patches: readonly RouteStatePatch[],
  expectedRevision: number,
  trusted = false,
  restore = false,
): RouteLanded<z.infer<S>> | Agent.RouteRefusal {
  const stale = checkRevision(envelope, expectedRevision);
  if (stale) return stale;
  if (
    !restore &&
    patches.some((patch) => patch.path.at(-1) === "invalid" || suppliedInvalid(patch.value))
  )
    return Agent.refuse(
      "refused",
      "Caller edits cannot supply invalid markers",
      "Replace the cell with a valid edit.",
    );
  const observed = new Set(["basis", "reading", "snapshot", "takenAt", "readback", "consent"]);
  if (!trusted && patches.some((patch) => observed.has(String(patch.path[0]))))
    return Agent.refuse(
      "refused",
      "Host observations cannot be changed by an edit",
      "Use the route's read or capture command.",
    );

  if (
    !trusted &&
    !restore &&
    patches.some(
      (patch) =>
        (patch.path.at(-1) === "by" && patch.path.at(-2) === "edit") ||
        (patch.path.at(-1) === "edit" &&
          isRecord(patch.value) &&
          Object.hasOwn(patch.value, "by")) ||
        suppliedStamp(patch.value),
    )
  )
    return Agent.refuse(
      "refused",
      "Caller edits cannot supply by",
      "The host stamps the accepted edit's author.",
    );

  let draft = structuredClone(envelope.doc) as Record<string, unknown>;
  try {
    for (const patch of patches) {
      if (restore && patch.path.length === 0) draft = structuredClone(patch.value) as typeof draft;
      else applyPatch(draft, structuredClone(patch));
    }
  } catch (error) {
    return Agent.refuse("error", message(error), "patch paths must address plain document keys.");
  }
  const invalidEdit = restore ? null : spec.validateEdit?.(draft, envelope.doc, by);
  if (invalidEdit)
    return Agent.refuse("refused", invalidEdit, "Correct the staged edit and try again.");
  const stamped = restore ? draft : stampChanges(draft, envelope.doc, by, expectedRevision);
  const checked = commitDoc(spec, envelope, stamped);
  if (!checked.ok || restore || !spec.reconcileEdit) return checked;
  return commitDoc(
    spec,
    envelope,
    spec.reconcileEdit(checked.envelope.doc, patches) ?? checked.envelope.doc,
  );
}

const suppliedStamp = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(suppliedStamp)
    : isRecord(value) &&
      Object.entries(value).some(
        ([key, child]) =>
          (key === "edit" && isRecord(child) && Object.hasOwn(child, "by")) || suppliedStamp(child),
      );

const suppliedInvalid = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(suppliedInvalid)
    : isRecord(value) &&
      (Object.hasOwn(value, "invalid") || Object.values(value).some(suppliedInvalid));

function checkRevision(
  envelope: Pick<RouteEnvelope<unknown>, "revision">,
  expectedRevision: number,
): Agent.RouteRefusal | null {
  return expectedRevision === envelope.revision
    ? null
    : {
        ...Agent.refuse(
          "refused",
          `the document moved to r${envelope.revision}`,
          "re-read before patching.",
          "stale_revision",
        ),
        revision: envelope.revision,
      };
}

function commitDoc<S extends z.ZodType>(
  spec: RouteStateSpec<S>,
  envelope: RouteEnvelope<unknown>,
  next: unknown,
): RouteLanded<z.infer<S>> | Agent.RouteRefusal {
  const writeSchema = spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;
  const checked = writeSchema.safeParse(next);
  if (!checked.success)
    return Agent.refuse("error", "the patched document is invalid", formatZodError(checked.error));
  const parsed = spec.schema.safeParse(next);
  if (!parsed.success)
    return Agent.refuse("error", "the patched document is invalid", formatZodError(parsed.error));
  return {
    ok: true,
    envelope: { ...envelope, revision: envelope.revision + 1, doc: parsed.data },
    changed: true,
  };
}

function applyPatch(root: Record<string, unknown>, patch: RouteStatePatch): void {
  if (patch.path.length === 0) return;
  if (patch.path.some((segment) => FORBIDDEN_SEGMENTS.has(String(segment))))
    throw new Error(`patch path ${formatPath(patch.path)} contains a forbidden segment`);
  let node = root;
  for (let index = 0; index < patch.path.length - 1; index++) {
    const segment = String(patch.path[index]);
    const next = node[segment];
    if (next == null) node[segment] = {};
    else if (!isRecord(next))
      throw new Error(`patch path ${formatPath(patch.path)} is not an object`);
    node = node[segment] as Record<string, unknown>;
  }
  const last = String(patch.path.at(-1));
  if ("value" in patch) node[last] = patch.value;
  else delete node[last];
}

function formatPath(path: (string | number)[]): string {
  return `[${path.map((segment) => JSON.stringify(segment)).join(", ")}]`;
}

function formatZodError(error: z.ZodError): string {
  return (
    error.issues
      .map((issue) =>
        issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
      )
      .join("; ") +
    (error.issues.some((issue) => issue.path.includes("edit"))
      ? ' Cell edits wrap the typed value: patch path ["equipmentFlows","<id>","edit"] with value {"value":1050}. For another cell, read its value schema.'
      : "")
  );
}

function stampChanges(
  next: unknown,
  prior: unknown,
  by: Agent.WorkAuthor,
  base: number,
  at = new Date().toISOString(),
  depth = 0,
): unknown {
  if (Array.isArray(next))
    return next.map((value, index) =>
      stampChanges(value, Array.isArray(prior) ? prior[index] : undefined, by, base, at, depth + 1),
    );
  if (!isRecord(next)) return next;
  const old = isRecord(prior) ? prior : {};
  return Object.fromEntries(
    Object.entries(next).map(([key, value]) => {
      if (
        depth === 0 &&
        ["basis", "reading", "snapshot", "source", "evidence", "spec"].includes(key)
      )
        return [key, value];
      if (depth === 0 && key === "excluded" && isRecord(value)) {
        const was = isRecord(old[key]) ? old[key] : {};
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([name, exclusion]) => [
              name,
              Agent.canonicalRouteInput(exclusion) === Agent.canonicalRouteInput(was[name])
                ? exclusion
                : isRecord(exclusion)
                  ? { ...exclusion, by: by }
                  : exclusion,
            ]),
          ),
        ];
      }
      if (
        key === "edit" &&
        isRecord(value) &&
        (Object.hasOwn(value, "value") || value.delete === true)
      ) {
        if (Agent.canonicalRouteInput(value) === Agent.canonicalRouteInput(old[key]))
          return [key, value];
        return [key, { ...value, by: by, at, base }];
      }
      return [key, stampChanges(value, old[key], by, base, at, depth + 1)];
    }),
  );
}

function draftEditSchema<V extends z.ZodType, E extends z.ZodRawShape = {}>(
  value: V,
  options?: { deletable?: boolean; extend?: E },
): ReturnType<typeof callerEdit<V, E>>;
function draftEditSchema(
  value: z.ZodType,
  { deletable = false, extend = {} }: { deletable?: boolean; extend?: z.ZodRawShape } = {},
) {
  return callerEdit(value, { deletable, extend });
}
const callerEdit = <V extends z.ZodType, E extends z.ZodRawShape>(
  value: V,
  { deletable, extend }: { deletable: boolean; extend: E },
) =>
  deletable
    ? Agent.deletableRung(value)
        .extend(Agent.CALLER_META)
        .extend(extend)
        .strict()
        .refine(Agent.oneWrite, Agent.ONE_WRITE)
    : Agent.valueRung(value)
        .extend(Agent.CALLER_META)
        .extend(extend)
        .strict()
        .refine(Agent.oneWrite, Agent.ONE_WRITE);

const HISTORY_META_MAX_BYTES = 4096;

export type WorkWrite = z.infer<typeof workWriteSchema>;

const workAuthorOf = (
  actor: Agent.ShellTimelineActor,
): import("@pe/host-contracts/agent").WorkAuthor => (actor.kind === "pea" ? "pea" : "human");

const stepOf = (edit: WorkEdit) =>
  `${workAuthorOf(edit.record.actor)}:${edit.record.press ?? `r${edit.revision}`}`;

function workEditAck(key: WorkKey, edit: WorkEdit, history: readonly WorkEdit[]): WorkWriteAck {
  const { record } = edit;
  let restored: WorkEdit | undefined = edit;
  while (restored?.record.kind === "restore") {
    const target: number | undefined = restored.record.restores;
    restored = history.find((other) => other.revision === target);
  }
  const patch = (path: RouteStatePatch["path"], value: unknown): RouteStatePatch =>
    value === undefined ? { path: [...path] } : { path: [...path], value: structuredClone(value) };
  return {
    key,
    kind: record.kind === "retire" ? "publish" : record.kind,
    by: workAuthorOf(record.actor),
    actor: record.actor,
    eventScope: key.binding === "document" ? { document: key.target } : null,
    press: record.kind === "apply" ? (record.press ?? null) : null,
    ...(record.kind === "apply" && record.label !== undefined && { label: record.label }),
    ...(record.kind === "apply" && record.meta !== undefined && { meta: record.meta }),
    ...(record.kind === "apply" && { step: stepOf(edit) }),
    ...(record.kind === "restore" && { restoreOf: record.restores }),
    ...(record.kind === "restore" &&
      restored?.record.kind === "apply" && { step: stepOf(restored) }),
    ...(record.receipt !== undefined && { receiptId: record.receipt }),
    base: edit.base,
    revision: edit.revision,
    patches: record.changes.map(({ path, after }) => patch(path, after)),
    inverse: record.changes.map(({ path, before }) => patch(path, before)),
    undoable: record.kind === "apply",
    at: record.at,
  };
}

function editableCells(
  doc: unknown,
  paths: readonly Agent.WorkPath[],
): { path: (string | number)[]; cell: import("@pe/host-contracts/agent/draft").CellLike }[] {
  const cells: ReturnType<typeof editableCells> = [];
  const visit = (value: unknown, parts: Agent.WorkPath, path: (string | number)[]) => {
    if (!parts.length) {
      if (value !== null && typeof value === "object")
        cells.push({ path, cell: value as import("@pe/host-contracts/agent/draft").CellLike });
      return;
    }
    if (value === null || typeof value !== "object") return;
    const [part, ...rest] = parts;
    if (part === "*")
      for (const key of Object.keys(value))
        visit((value as Record<string, unknown>)[key], rest, [...path, key]);
    else visit((value as Record<string | number, unknown>)[part!], rest, [...path, part!]);
  };
  for (const path of paths) visit(doc, path, []);
  return cells;
}

function workCounts(doc: unknown, paths: readonly Agent.WorkPath[]) {
  const cells = editableCells(doc, paths).map((entry) => entry.cell);
  return {
    unfinished: cells.filter((cell) => cell.edit != null).length,
  };
}

export interface RouteWorkspaceRegistration extends Agent.HostWorkRegistration {
  readonly historyDetail?: z.ZodType;
  readonly sheet?: SheetSlotData;
}

export type LineageWorkMove = Readonly<{
  id: string;
  from: Agent.DocumentKey;
  to: Agent.DocumentKey;
}>;

export type RouteWorkspaceEvent = {
  type: "route_workspace";
  scope: WorkKey;
  route: string;
  revision: number;
};

type WorkListener = (
  result: { value: Awaited<ReturnType<RouteWorkspace["read"]>> } | { error: string },
) => void;

export type TimelineReceipts = () => Promise<readonly Agent.ActionStatus[]>;
export type RouteWorkspaceOptions = {
  registrations: readonly RouteWorkspaceRegistration[];
  workRead: WorkRead["Service"];
  workWrite: CoreWorkWrite["Service"];
  workRoutes: WorkRoutes["Service"];
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

const ENVELOPE_VERSION = 1;
const OPEN_REGISTER = { targetKey: "open-work", route: "register" };

export class SaveAsOccupied extends Error {
  readonly code = "save-as.occupied";
  readonly routes: readonly string[];
  constructor(routes: readonly string[]) {
    super(`Save As Work destination is occupied for '${routes.join("', '")}'.`);
    this.routes = routes;
  }
}

const actorOf = (writer: Writer): Agent.ShellTimelineActor =>
  Agent.shellTimelineActor(
    writer.caller.kind === "page" && writer.caller.initiator
      ? writer.caller.initiator
      : writer.caller,
  );

export class RouteWorkspace {
  readonly #registry = new Map<string, RouteWorkspaceRegistration>();
  #tail = Promise.resolve();
  #lineageBlocked = false;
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

  readonly ready: Promise<void>;
  async #retireRoutes(specs = this.options.registrations.map(({ spec }) => spec)): Promise<void> {
    const retired = new Set(specs.flatMap((spec) => spec.retired ?? []));
    if (!retired.size) return;
    for (const route of retired)
      if (this.#registry.has(route))
        throw Error(`Retired Work route is still registered: ${route}`);
    await this.options.run(this.options.workWrite.retireRoutes([...retired]));
  }

  register(registration: RouteWorkspaceRegistration): () => void {
    const route = registration.spec.route;
    const stamp = registration.spec.schemaVersion ?? 1;
    if (!Number.isSafeInteger(stamp) || stamp < 1) throw new Error("Invalid Work schema version");
    if (route.includes(":")) throw new Error(`route name '${route}' cannot contain ':'`);
    if (this.#registry.has(route)) throw new Error(`duplicate route '${route}'`);
    if ((registration.spec.scopeKind === "file") !== Agent.isFileWorkRoute(route))
      throw new Error(`route '${route}' cannot bind ${registration.spec.scopeKind} Work`);
    toJsonSchema(registration.spec.schema);
    this.#registry.set(route, registration);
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

  #documentRoutes(also: Iterable<string> = []): string[] {
    return [...new Set([...this.#registry.keys(), ...also])].filter(
      (route) => !Agent.isFileWorkRoute(route),
    );
  }

  admittedRoutes(): import("@pe/host-contracts/agent").AdmittedView[] {
    return [];
  }

  spec(workRoute: string): RouteStateSpec<z.ZodType> | undefined {
    return this.#registry.get(workRoute)?.spec;
  }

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

  async instances() {
    return this.#serialized(async () => {
      await this.ready;
      const census = await this.options.run(this.options.workRead.list);
      let invalidIdentities = 0;
      const works = census.records.flatMap((record) => {
        if (record.route === OPEN_REGISTER.route && record.address === OPEN_REGISTER.targetKey)
          return [];
        const scope = Agent.parseWorkKey(record.address);
        if (scope?.route !== record.route) {
          invalidIdentities++;
          return [];
        }
        const spec = this.#registry.get(record.route)?.spec;
        const doc = spec && record.current ? decodeStored(spec, record.doc) : undefined;
        return [
          {
            id: Agent.workKey(scope),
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

  read(scope: WorkKey, route: string) {
    return this.#read(scope, route, false);
  }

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
        handle: Agent.workHandle(scope, envelope.revision),
        schemaVersion: envelope.schemaVersion ?? null,
        schema: toJsonSchema(spec.schema),
      };
    });
  }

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
        Agent.refuse(
          "refused",
          "Shared Work edits need a person or Pea",
          "Edit through a person or Pea.",
        ),
      );
    if (actor.kind === "human" && input.kind === "apply" && !input.press)
      return Promise.resolve(
        Agent.refuse("refused", "a human edit needs a press", "Mint a press before dispatch."),
      );
    return this.#apply(scope, route, writer, input.patches, input.expectedRevision, {
      ...input,
      trusted: false,
      receipts,
    });
  }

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
      receipts?: TimelineReceipts;
    },
  ): Promise<Agent.RouteStateWriteResult> {
    const by = workAuthorOf(actorOf(writer));
    if (scope.route !== route)
      return Agent.refuse(
        "refused",
        "Work identity does not match the route",
        "Use the Work key for this route.",
      );
    const registration = this.#registry.get(route);
    if (!registration) return unknownRoute(route);

    let meta = context.meta;
    if (meta !== undefined) {
      const invalid = (
        code: Agent.HistoryMetaRefusalCode,
        error: string,
      ): Agent.RouteStateWriteResult => ({
        ok: false,
        kind: "refused",
        code,
        error,
        hint: `Submit detail matching the admitted route schema within ${HISTORY_META_MAX_BYTES} bytes.`,
      });
      if (new TextEncoder().encode(JSON.stringify(meta)).byteLength > HISTORY_META_MAX_BYTES)
        return invalid("meta_too_large", `History detail exceeds ${HISTORY_META_MAX_BYTES} bytes`);
      if (!registration.historyDetail?.safeParse(meta).success)
        return invalid("invalid_meta", "History detail does not match the admitted schema");
      meta = structuredClone(meta);
    }
    return this.#serialized(async () => {
      const envelope = await this.#load(scope, registration.spec);
      if (!envelope)
        return Agent.refuse(
          "refused",
          "Work has no initial value",
          "Provide Work matching the current schema before editing.",
        );
      let write: ReturnType<CoreWorkWrite["Service"]["put"]>;
      if (context.kind === "restore") {
        const { acks } = await this.#history(scope, envelope.revision);
        const recorded = acks.findLast((ack) => ack.revision === context.restoreOf);
        if (
          !recorded ||
          Agent.canonicalRouteInput(recorded.inverse) !== Agent.canonicalRouteInput(patches) ||
          envelope.revision !== expectedRevision
        )
          return Agent.refuse(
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
        return Agent.refuse(
          "refused",
          outcome.failure.message,
          "Re-read Work before retrying.",
          outcome.failure.problem === "work.stale" ? "stale_revision" : undefined,
        );
      const written = outcome.success;
      const { acks } = await this.#history(scope, written.revision);
      this.#announce(scope, written.revision);
      return {
        ok: true,
        revision: written.revision,
        handle: Agent.workHandle(scope, written.revision),
        doc: structuredClone(written.doc),
        write: ackAt(acks, written.revision),
      };
    });
  }

  async #history(scope: WorkKey, revision: number) {
    const edits = await this.options.run(
      this.options.workRead.history(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const acks = edits.map((edit) => workEditAck(scope, edit, edits));
    return { from: acks[0]?.revision ?? revision + 1, acks };
  }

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

  async documentWorkHistory(document: import("@pe/host-contracts/agent").DocumentKey) {
    return this.#serialized(async () => {
      const writes: WorkWriteAck[] = [];
      for (const route of this.#documentRoutes()) {
        const key = Agent.bindWork(route, document);
        const envelope = await this.#load(key, this.#registry.get(route)!.spec, false);
        if (envelope) writes.push(...(await this.#history(key, envelope.revision)).acks);
      }
      return writes;
    });
  }

  async #restorable(
    scope: WorkKey,
    by: Agent.WorkAuthor,
    restoreOf: number | undefined,
    envelope: { revision: number; doc: unknown },
    acks: readonly WorkWriteAck[],
    receipts: TimelineReceipts | undefined,
  ): Promise<Agent.RouteStateWriteResult | null> {
    if (!receipts)
      return Agent.refuse(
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
      return Agent.refuse(
        "refused",
        `Restoring r${restoreOf} is not ${by === "pea" ? "Pea's" : "the person's"} own next Timeline step on this Work`,
        "Re-read the Timeline.",
      );
    return candidate.refusal
      ? Agent.refuse("refused", candidate.refusal, "Re-read the Timeline.")
      : null;
  }

  async timeline(
    works: readonly WorkKey[],
    by: Agent.WorkAuthor,
    receipts: readonly Agent.ActionStatus[],
  ): Promise<TimelinePart> {
    return projectWorks(await this.#timelineWorks(works), receipts, by);
  }

  async step(
    works: readonly WorkKey[],
    writer: Writer,
    direction: "undo" | "redo",
    expected: Agent.StepRef,
    receipts: TimelineReceipts,
  ): Promise<Agent.RouteStateWriteResult> {
    const by = workAuthorOf(actorOf(writer));
    const read = await this.#timelineWorks(works);
    const sampled = await receipts();
    const journals = read.map((work) => timelineJournal(work, sampled));
    const candidate = projectWorks(read, sampled, by, journals)[direction];
    if (!candidate)
      return Agent.refuse("refused", `Nothing to ${direction}`, "Re-read the Timeline.");
    if (!sameStep(candidate.ref, expected))
      return Agent.refuse(
        "refused",
        `The Timeline changed: ${direction} would now take "${candidate.ref.label}"`,
        "Re-read the Timeline.",
        "stale_revision",
      );
    if (candidate.refusal)
      return Agent.refuse("refused", candidate.refusal, "Re-read the Timeline.");
    const index = read.findIndex(
      (work) =>
        "work" in candidate.ref && Agent.workKey(work.key) === Agent.workKey(candidate.ref.work),
    );
    const scope = read[index]!.key;
    let accepted: Agent.RouteStateWriteResult | undefined;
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
      : Agent.refuse(
          "refused",
          result.ok ? "Nothing restored" : result.message,
          "Re-read the Timeline.",
        );
  }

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
    registration.spec.schema.parse(stampChanges(seed, undefined, "human", 0));
    return seed;
  }

  async start(
    scope: WorkKey,
    seed: unknown,
    writer: Writer,
    receiptId?: string,
  ): Promise<Agent.RouteStateWriteResult> {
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
          ? Agent.refuse("refused", "Work already exists", "Open the existing Work.")
          : Agent.refuse("refused", outcome.failure.message, "Re-read Work before retrying.");
      const written = outcome.success;
      const { acks } = await this.#history(scope, written.revision);
      this.#announce(scope, written.revision);
      return {
        ok: true,
        revision: written.revision,
        handle: Agent.workHandle(scope, written.revision),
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
    const target = Agent.workKey(scope);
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
      if (event.route === route && Agent.workKey(event.scope) === target) refresh();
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

  subscribe(listener: (event: RouteWorkspaceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  changed(scope: WorkKey, revision: number): Promise<void> {
    return this.#serialized(async () => this.#announce(scope, revision));
  }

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

  applyDocumentLineage(moves: readonly LineageWorkMove[], publish: () => void): Promise<void> {
    const held = Agent.canonicalRouteInput(moves);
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
      const stored = new Map(saved.records.map((row) => [row.address, row.revision]));
      const routes = this.#documentRoutes(saved.records.map((row) => row.route));
      const landed = new Set(await run(workRead.landedMoves));
      const pending = moves.filter(({ id }) => !landed.has(id));
      const moving: WorkMove[] = [];
      const conflicts: string[] = [];
      for (const route of routes) {
        const at = (key: Agent.DocumentKey) => Agent.workKey(Agent.bindWork(route, key));
        const walkers = new Map<string, { source: string; revision: number }>();
        const left = new Set<string>();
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

function ackAt(acks: readonly WorkWriteAck[], revision: number): WorkWriteAck {
  const ack = acks.findLast((entry) => entry.revision === revision);
  if (!ack) throw Error(`Work history holds no edit at r${revision}`);
  return ack;
}

function emptyEnvelope(
  spec: RouteStateSpec<z.ZodType>,
  revision = 0,
): RouteEnvelope<unknown> | null {
  const empty = spec.schema.safeParse({});
  if (!empty.success) return null;
  return {
    version: ENVELOPE_VERSION,
    schemaVersion: spec.schemaVersion ?? 1,
    revision,
    doc: empty.data,
  };
}

function storedProblem(spec: RouteStateSpec<z.ZodType>, doc: unknown): string | null {
  const schema = spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;
  const parsed = schema.safeParse(doc);
  if (!parsed.success) return z.prettifyError(parsed.error);
  return stagedRows(spec.route, doc).some((row) => row.by == null)
    ? "Staged Work has no caller stamp"
    : null;
}

function decodeStored(spec: RouteStateSpec<z.ZodType>, doc: unknown): unknown {
  if (storedProblem(spec, doc)) return undefined;
  const schema = spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;
  return schema.parse(doc);
}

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

function unknownRoute(route: string): Agent.RouteStateWriteResult {
  return {
    ok: false,
    kind: "error",
    error: `unknown route '${route}'`,
    hint: "list the registered routes before addressing one.",
  };
}
