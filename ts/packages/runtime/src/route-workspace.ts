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
import { workAuthor, type Writer } from "@pe/host-core/identity";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import type {
  WorkWrite as CoreWorkWrite,
  WorkMove,
  WorkRead,
  WorkRoutes,
} from "@pe/host-core/services";
import { Effect } from "effect";
import { z } from "zod";

import type { TimelinePart } from "@pe/host-core/journal";

function refuse(
  kind: Agent.RouteWriteKind,
  error: string,
  hint: string,
  code?: Agent.RouteRefusalCode,
): Agent.RouteRefusal {
  return { ok: false, kind, error, hint, ...(code ? { code } : {}) };
}

const sameStep = (a: Agent.StepRef, b: Agent.StepRef): boolean =>
  "step" in a ? "step" in b && a.step === b.step : "homeWrite" in b && a.homeWrite === b.homeWrite;

type DocumentState = { revision: number; doc: unknown };

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const observed = new Set(["basis", "reading", "snapshot", "takenAt", "readback", "consent"]);
const seedEdit = Agent.deletableRung(z.unknown())
  .extend(Agent.CALLER_META)
  .loose()
  .refine(Agent.oneWrite, Agent.ONE_WRITE);

function checkInput(
  path: RouteStatePatch["path"],
  value: unknown,
  mode: "apply" | "publish" | "seed",
): void {
  const key = path.at(-1);
  if (key === "invalid") throw Error("Caller edits cannot supply invalid markers");
  if (
    mode !== "publish" &&
    key === "by" &&
    (path.at(-2) === "edit" || (path.length === 3 && path[0] === "excluded"))
  )
    throw Error("Caller edits cannot supply by");
  if (mode === "seed" && key === "edit" && value != null) seedEdit.parse(value);
  if (Array.isArray(value) || isRecord(value))
    for (const [part, child] of Object.entries(value)) checkInput([...path, part], child, mode);
}

function applyPatches(
  spec: RouteStateSpec<z.ZodType>,
  prior: DocumentState,
  by: Agent.WorkAuthor,
  patches: readonly RouteStatePatch[],
  trusted: boolean,
): { ok: true; doc: unknown } | Agent.RouteRefusal {
  const draft = structuredClone(prior.doc) as Record<string, unknown>;
  for (const patch of patches) {
    if (!trusted && observed.has(String(patch.path[0])))
      return refuse(
        "refused",
        "Host observations cannot be changed by an edit",
        "Use the route's read or capture command.",
      );
    try {
      checkInput(patch.path, patch.value, trusted ? "publish" : "apply");
    } catch (error) {
      return refuse("refused", message(error), "Submit the value without host stamps.");
    }
    try {
      applyPatch(draft, structuredClone(patch));
    } catch (error) {
      return refuse("error", message(error), "patch paths must address plain document keys.");
    }
  }
  const problem = spec.validateEdit?.(draft, prior.doc, by);
  if (problem) return refuse("refused", problem, "Correct the staged edit and try again.");
  const checked = strictSchema(spec).safeParse(stampChanges(draft, prior.doc, by, prior.revision));
  if (!checked.success)
    return refuse("error", "the patched document is invalid", formatZodError(checked.error));
  return { ok: true, doc: spec.reconcileEdit?.(checked.data, patches) ?? checked.data };
}

function applyPatch(root: Record<string, unknown>, patch: RouteStatePatch): void {
  if (patch.path.length === 0) return;
  if (patch.path.some((segment) => FORBIDDEN_SEGMENTS.has(String(segment))))
    throw new Error(`patch path ${formatPath(patch.path)} contains a forbidden segment`);
  let node = root;
  for (let index = 0; index < patch.path.length - 1; index++) {
    const segment = String(patch.path[index]);
    const next = node[segment];
    if (!Object.hasOwn(node, segment)) node[segment] = {};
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

const HISTORY_META_MAX_BYTES = 4096;

export type WorkWrite = z.infer<typeof workWriteSchema>;

function workEditAck(key: WorkKey, edit: WorkEdit): WorkWriteAck {
  const { record } = edit;
  const patch = (path: RouteStatePatch["path"], value: unknown): RouteStatePatch =>
    value === undefined ? { path: [...path] } : { path: [...path], value: structuredClone(value) };
  return {
    key,
    kind: record.kind === "retire" ? "publish" : record.kind,
    by: edit.author ? (workAuthor(record.actor)?.by ?? "unknown") : "unknown",
    author: edit.author,
    actor: edit.author ? record.actor : null,
    press: record.kind === "apply" ? (record.press ?? null) : null,
    ...(record.kind === "apply" && record.label !== undefined && { label: record.label }),
    ...(record.kind === "apply" && record.meta !== undefined && { meta: record.meta }),
    ...(record.kind === "restore" && { restoreOf: record.restores }),
    receiptId: record.receipt ?? record.consumedBy,
    base: edit.base,
    revision: edit.revision,
    patches: record.changes.map(({ path, after }) => patch(path, after)),
    inverse: record.changes.map(({ path, before }) => patch(path, before)),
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

export type RouteWorkspaceOptions = {
  registrations: readonly RouteWorkspaceRegistration[];
  workRead: WorkRead["Service"];
  workWrite: CoreWorkWrite["Service"];
  workRoutes: WorkRoutes["Service"];
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

const OPEN_REGISTER = { targetKey: "open-work", route: "register" };

export class SaveAsOccupied extends Error {
  readonly code = "save-as.occupied";
  readonly routes: readonly string[];
  constructor(routes: readonly string[]) {
    super(`Save As Work destination is occupied for '${routes.join("', '")}'.`);
    this.routes = routes;
  }
}

export class RouteWorkspace {
  readonly #registry = new Map<string, RouteWorkspaceRegistration>();
  #tail = Promise.resolve();
  #lineageBlocked = false;
  readonly #heldLineage = new Map<string, SaveAsOccupied>();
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
      check: (doc) => decodeStored(registration.spec, doc).problem,
      defaults: () => registration.spec.schema.safeParse({}).data,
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
        const doc = spec && record.current ? decodeStored(spec, record.doc).doc : undefined;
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
    return this.#read(scope, route, true);
  }

  async #read(scope: WorkKey, route: string, view: boolean) {
    const registration = this.#registry.get(route);
    if (!registration) return null;
    const { spec } = registration;
    return this.#serialized(async () => {
      const envelope = await this.#load(scope, spec, view);
      if (!envelope) return null;
      return {
        ...(view && { history: await this.#history(scope, envelope.revision) }),
        route,
        title: spec.title,
        description: spec.description,
        doc: structuredClone(envelope.doc),
        revision: envelope.revision,
        handle: Agent.workHandle(scope, envelope.revision),
        schemaVersion: spec.schemaVersion ?? 1,
        schema: toJsonSchema(spec.schema),
      };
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
    return this.#apply(
      scope,
      route,
      writer,
      { kind: "apply", patches, expectedRevision, press: null },
      true,
      receiptId,
    );
  }
  write(scope: WorkKey, route: string, writer: Writer, input: WorkWrite) {
    return this.#apply(scope, route, writer, input, false);
  }
  async #apply(
    scope: WorkKey,
    route: string,
    writer: Writer,
    input: WorkWrite,
    trusted: boolean,
    receiptId?: string,
  ): Promise<Agent.RouteStateWriteResult> {
    const { patches, expectedRevision, press, kind, restoreOf, label } = input;
    const author = workAuthor(writer.caller);
    if (!author) return refuse("refused", "Work needs an identified writer", "Check the session.");
    const { by } = author;
    if (!trusted && by === "human" && kind === "apply" && !press)
      return refuse("refused", "a human edit needs a press", "Mint a press before dispatch.");
    if (scope.route !== route)
      return refuse(
        "refused",
        "Work identity does not match the route",
        "Use the Work key for this route.",
      );
    const registration = this.#registry.get(route);
    if (!registration) return unknownRoute(route);

    let meta = input.meta;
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
        return refuse(
          "refused",
          "Work has no initial value",
          "Provide Work matching the current schema before editing.",
        );
      if (kind === "restore") {
        if (!restoreOf) return refuse("refused", "This inverse is unknown", "Re-read Work.");
        return this.#commit(
          scope,
          this.options.workWrite.undo(scope, writer, {
            restoreOf,
            expectedRevision,
            inverse: patches,
          }),
        );
      }
      if (expectedRevision !== envelope.revision)
        return {
          ...refuse(
            "refused",
            `the document moved to r${envelope.revision}`,
            "re-read before patching.",
            "stale_revision",
          ),
          revision: envelope.revision,
        };
      const applied = applyPatches(registration.spec, envelope, by, patches, trusted);
      if (!applied.ok) return applied;
      const refusal = await registration.admit?.(applied.doc, patches, {
        scope,
        by,
        prior: envelope.doc,
      });
      if (refusal) return refusal;
      return this.#commit(
        scope,
        this.options.workWrite.put(
          scope,
          {
            doc: applied.doc,
            expectedRevision,
            kind: trusted ? "publish" : "apply",
            ...(!trusted && { press }),
            label,
            meta,
            receipt: receiptId,
          },
          writer,
        ),
      );
    });
  }

  async #commit(
    scope: WorkKey,
    write: ReturnType<CoreWorkWrite["Service"]["put"]>,
    seed = false,
  ): Promise<Agent.RouteStateWriteResult> {
    const outcome = await this.options.run(Effect.result(write));
    if (outcome._tag === "Failure") {
      const stale = outcome.failure.problem === "work.stale";
      if (seed && stale) return refuse("refused", "Work already exists", "Open the existing Work.");
      return refuse(
        "refused",
        outcome.failure.message,
        "Re-read Work before retrying.",
        stale ? "stale_revision" : undefined,
      );
    }
    const { revision, doc } = outcome.success;
    const { acks } = await this.#history(scope, revision);
    this.#announce(scope, revision);
    return {
      ok: true,
      revision,
      doc,
      handle: Agent.workHandle(scope, revision),
      write: ackAt(acks, revision),
    };
  }

  async #history(scope: WorkKey, revision: number) {
    const edits = await this.options.run(
      this.options.workRead.history(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const acks = edits.map((edit) => workEditAck(scope, edit));
    return { from: acks[0]?.revision ?? revision + 1, acks };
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

  timeline(works: readonly WorkKey[], author: string | null, home?: () => Promise<TimelinePart>) {
    return this.#serialized(async (): Promise<Agent.WorkTimeline> => {
      const { rows, undo, redo } = await this.#select(works, author, home);
      return {
        rows,
        undo: undo && !undo.refusal ? undo.ref : null,
        redo: redo && !redo.refusal ? redo.ref : null,
        refusal: { undo: undo?.refusal ?? null, redo: redo?.refusal ?? null },
      };
    });
  }

  async #select(
    works: readonly WorkKey[],
    author: string | null,
    home?: () => Promise<TimelinePart>,
  ) {
    const members = works.filter((key) => this.#registry.has(key.route));
    return this.options.run(this.options.workRead.timeline(members, author, await home?.()));
  }

  step(
    works: readonly WorkKey[],
    writer: Writer,
    direction: "undo" | "redo",
    expected: Agent.StepRef,
    home?: () => Promise<TimelinePart>,
    undoHome?: (ref: Agent.StepRef) => Promise<unknown>,
  ) {
    return this.#serialized(async () => {
      const next = (await this.#select(works, workAuthor(writer.caller)?.key ?? null, home))[
        direction
      ];
      if (!next || !sameStep(next.ref, expected))
        return refuse(
          "refused",
          "The Timeline changed. Nothing was restored.",
          "Re-read the Timeline.",
          "stale_revision",
        );
      if (next.refusal) return refuse("refused", next.refusal, "Re-read the Timeline.");
      if ("homeWrite" in next.ref && undoHome) return undoHome(next.ref);
      if (!next.plan) throw Error("Missing Work step");
      let revision = next.plan.head;
      let result: Agent.RouteStateWriteResult | undefined;
      const key = next.plan.key;
      for (const restoreOf of next.plan.revisions) {
        result = await this.#commit(
          key,
          this.options.workWrite.undo(key, writer, { restoreOf, expectedRevision: revision }),
        );
        if (!result.ok) return result;
        revision = result.revision;
      }
      return result;
    });
  }

  validateSeed(scope: WorkKey, seed: unknown, writer: Writer): unknown {
    const author = workAuthor(writer.caller);
    if (!author) throw Error("Work needs an identified writer");
    const registration = this.#registry.get(scope.route);
    if (!registration) throw Error(`Unknown Work route ${scope.route}`);
    checkInput([], seed, "seed");
    return registration.spec.schema.parse(stampChanges(seed, undefined, author.by, 0));
  }

  async start(
    scope: WorkKey,
    seed: unknown,
    writer: Writer,
    receiptId?: string,
  ): Promise<Agent.RouteStateWriteResult> {
    const doc = this.validateSeed(scope, seed, writer);
    return this.#serialized(() =>
      this.#commit(
        scope,
        this.options.workWrite.put(
          scope,
          {
            doc,
            expectedRevision: 0,
            kind: "publish",
            receipt: receiptId,
          },
          writer,
        ),
        true,
      ),
    );
  }

  subscribe(listener: (event: RouteWorkspaceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  changed(scope: WorkKey, revision: number): Promise<void> {
    return this.#serialized(async () => this.#announce(scope, revision));
  }

  async #load(
    scope: WorkKey,
    spec: RouteStateSpec<z.ZodType>,
    create = true,
  ): Promise<DocumentState | null> {
    await this.ready;
    const stored = await this.options.run(
      this.options.workRead.get(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const doc = stored.revision > 0 ? decodeStored(spec, stored.doc).doc : undefined;
    const value = doc === undefined && create ? spec.schema.safeParse({}).data : doc;
    return value === undefined ? null : { revision: stored.revision, doc: value };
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

const strictSchema = (spec: RouteStateSpec<z.ZodType>) =>
  spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;

function decodeStored(spec: RouteStateSpec<z.ZodType>, doc: unknown) {
  const parsed = strictSchema(spec).safeParse(doc);
  const problem = !parsed.success
    ? z.prettifyError(parsed.error)
    : stagedRows(spec.route, doc).some((row) => row.by == null)
      ? "Staged Work has no caller stamp"
      : null;
  return { problem, doc: problem ? undefined : parsed.data };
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
