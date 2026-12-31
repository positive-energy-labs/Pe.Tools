import * as Agent from "@pe/host-contracts/agent";

import {
  isRecord,
  message,
  workWriteSchema,
  type RouteStatePatch,
  type RouteStateSpec,
  type WorkEdit,
  type WorkKey,
  type WorkProblem,
  type WorkWriteAck,
} from "@pe/host-contracts/agent/route-state";
import type { SheetSlotData } from "@pe/host-contracts/agent/slots";
import type { DesignAlternatives } from "@pe/host-core/history";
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

import { parsedEdits, schemaProblems, type TimelinePart } from "@pe/host-core/journal";

function refuse(
  kind: Agent.RouteWriteKind,
  error: string,
  hint: string,
  code?: Agent.RouteRefusalCode,
): Agent.RouteRefusal {
  return { ok: false, kind, error, hint, ...(code ? { code } : {}) };
}

const STAGE_EARLIER =
  "Nothing was restored. Read the Work again and stage the earlier value as a new edit.";
const sameStep = (a: Agent.StepRef, b: Agent.StepRef): boolean =>
  "step" in a ? "step" in b && a.step === b.step : "homeWrite" in b && a.homeWrite === b.homeWrite;

type DocumentState = {
  revision: number;
  stored: unknown;
  doc: unknown;
  problems: readonly WorkProblem[];
};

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
  if (
    mode !== "publish" &&
    (key === "suggestion" ||
      (path.at(-2) === "edit" && Agent.HOST_STAMPS.some((stamp) => stamp === key)))
  )
    throw Error(`Caller edits cannot supply ${key}`);
  if (key === "invalid") throw Error("Caller edits cannot supply invalid markers");
  if (mode !== "publish" && key === "by" && path.length === 3 && path[0] === "excluded")
    throw Error("Caller edits cannot supply by");
  if (mode === "seed" && key === "edit" && value != null) seedEdit.parse(value);
  if (Array.isArray(value) || isRecord(value))
    for (const [part, child] of Object.entries(value)) checkInput([...path, part], child, mode);
}

type ReviewPatch = {
  readonly path: RouteStatePatch["path"];
  readonly review: "accept" | "reject";
  readonly expectedVersion?: string;
};
type DraftPatch = RouteStatePatch | ReviewPatch;

function reviewed(
  stored: unknown,
  { path, review, expectedVersion }: ReviewPatch,
  by: Agent.WorkAuthor,
) {
  if (by === "pea") throw Error("Only a person reviews what Pea staged");
  const suggestion = [...path.slice(0, -1), "suggestion"];
  const held = suggestion.reduce<unknown>(
    (at, key) => (isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined),
    stored,
  );
  const edit = isRecord(held) ? (held as Agent.Change) : null;
  if (!Agent.unreviewed(edit)) throw Error("Pea has nothing here waiting for review");
  if (expectedVersion !== Agent.cellEditVersion(edit))
    throw Error(
      "The suggestion changed. Read the current suggestion and send its exact expectedVersion.",
    );
  return [
    { path: suggestion },
    ...(review === "accept" ? [{ path, value: { ...edit, acceptedBy: by } }] : []),
  ];
}

type Stamps = {
  readonly by: Agent.WorkAuthor;
  readonly base: number;
  readonly at: string;
  readonly gesture?: string;
  readonly trusted: boolean;
  readonly permission?: "asked" | "standing";
};

function applyPatches(
  prior: DocumentState,
  {
    by,
    gesture,
    trusted,
    permission,
    recorded,
  }: Pick<Stamps, "by" | "gesture" | "trusted" | "permission"> & {
    readonly recorded?: unknown;
  },
  patches: readonly DraftPatch[],
  check: (next: unknown) => string | null,
): { ok: true; doc: unknown } | Agent.RouteRefusal {
  if (permission === "asked" && by !== "pea")
    return refuse("refused", "Only Pea can mark requested edits", "Omit asked.");
  const draft = structuredClone(prior.stored) as Record<string, unknown>;
  const reviews: RouteStatePatch[] = [];
  for (const patch of patches) {
    if ("review" in patch) {
      try {
        reviews.push(...reviewed(prior.stored, patch, by));
      } catch (error) {
        return refuse("refused", "Nothing was reviewed", message(error));
      }
      continue;
    }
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
      if (!trusted && patch.path.slice(0, -1).some((k) => k === "edit" || k === "suggestion"))
        throw Error("Replace the whole edit");
      if (patch.path.at(-1) === "edit" && patch.value == null)
        applyPatch(draft, { path: [...patch.path.slice(0, -1), "suggestion"] });
      applyPatch(draft, structuredClone(patch));
    } catch (error) {
      return refuse("error", message(error), "patch paths must address plain document keys.");
    }
  }
  const doc = stampChanges(
    draft,
    prior.stored,
    { by, base: prior.revision, at: new Date().toISOString(), gesture, trusted, permission },
    recorded,
  );
  for (const patch of reviews) applyPatch(doc as Record<string, unknown>, patch);
  if (by === "pea" && !trusted && lostEdit(prior.stored, doc))
    return refuse(
      "refused",
      "A person's value would be removed",
      "Name each cell to suggest a replacement.",
    );
  const problem = check(doc);
  return problem
    ? refuse(
        "error",
        "the patched document is invalid",
        problem.includes(".edit") ? problem + CELL_EDIT_HINT : problem,
      )
    : { ok: true, doc };
}

function lostEdit(prior: unknown, next: unknown): boolean {
  if (!isRecord(prior)) return false;
  const after = isRecord(next) ? next : {};
  if (isRecord(prior.edit) && (prior.edit.by !== "pea" || prior.edit.acceptedBy))
    return Agent.canonicalRouteInput(prior.edit) !== Agent.canonicalRouteInput(after.edit);
  return Object.entries(prior).some(
    ([key, value]) => key !== "suggestion" && key !== "edit" && lostEdit(value, after[key]),
  );
}

const CELL_EDIT_HINT =
  ' Cell edits wrap the typed value: patch path ["equipmentFlows","<id>","edit"] with value {"value":1050}. For another cell, read its value schema.';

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

const authored = (edit: unknown) =>
  isRecord(edit)
    ? Agent.canonicalRouteInput(
        Object.fromEntries(
          Object.entries(edit).filter(([key]) => !Agent.HOST_STAMPS.some((stamp) => stamp === key)),
        ),
      )
    : null;

function stampChanges(
  next: unknown,
  prior: unknown,
  stamps: Stamps,
  recorded?: unknown,
  depth = 0,
): unknown {
  if (Array.isArray(next))
    return next.map((value, index) =>
      stampChanges(
        value,
        Array.isArray(prior) ? prior[index] : undefined,
        stamps,
        Array.isArray(recorded) ? recorded[index] : undefined,
        depth + 1,
      ),
    );
  if (!isRecord(next)) return next;
  const old = isRecord(prior) ? prior : {};
  const saved = isRecord(recorded) ? recorded : {};
  const { by, base, at, gesture, permission, trusted } = stamps;
  const { edit } = next;
  if (
    isRecord(recorded) &&
    ("edit" in saved || "suggestion" in saved) &&
    authored(edit) === authored(saved.edit)
  )
    return saved;
  if (
    Object.hasOwn(next, "edit") &&
    (edit === null || isRecord(edit)) &&
    Agent.canonicalRouteInput(edit) !== Agent.canonicalRouteInput(old.edit)
  ) {
    const held = isRecord(old.edit) ? old.edit : null;
    const proposing =
      by === "pea" && !trusted && (!permission || (held && (held.by !== "pea" || held.acceptedBy)));
    const stamped = edit && {
      ...edit,
      by,
      base,
      at,
      ...(gesture && { gesture }),
      ...(by === "pea" && !proposing && permission === "asked" && { asked: true }),
    };
    const { suggestion: _, ...cell } = proposing && held ? old : next;
    return proposing
      ? {
          ...cell,
          edit: held,
          ...(stamped && !Agent.sameValue(edit, held) && { suggestion: stamped }),
        }
      : { ...cell, edit: stamped };
  }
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
                  ? { ...exclusion, by: stamps.by }
                  : exclusion,
            ]),
          ),
        ];
      }
      if (key === "edit" || key === "suggestion") return [key, value];
      return [key, stampChanges(value, old[key], stamps, saved[key], depth + 1)];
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
    ...(record.surface && { surface: record.surface }),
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
    unfinished: cells.filter((cell) => cell.edit != null || cell.suggestion).length,
  };
}

export interface RouteWorkspaceRegistration extends Agent.HostWorkRegistration {
  readonly historyDetail?: z.ZodType;
  readonly sheet?: SheetSlotData;
  readonly closed?: string;
}
type Derived = () => readonly RouteWorkspaceRegistration[];
class Registry extends Map<string, RouteWorkspaceRegistration> {
  readonly #derived: Derived;
  constructor(derived: Derived) {
    super();
    this.#derived = derived;
  }
  override get(route: string) {
    return super.get(route) ?? this.#derived().find(({ spec }) => spec.route === route);
  }
  override has(route: string) {
    return this.get(route) !== undefined;
  }
  override keys() {
    return [...super.keys(), ...this.#derived().map(({ spec }) => spec.route)].values();
  }
  override values() {
    return [...super.values(), ...this.#derived()].values();
  }
}
const rulesOf = ({ spec, closed }: RouteWorkspaceRegistration) => ({
  problems: (doc: unknown) => workProblems(spec, doc),
  defaults: () => spec.schema.safeParse({}).data,
  closed,
});

export type StagedDraft = {
  readonly key: WorkKey;
  readonly seen: number;
  readonly basis?: (stored: unknown) => unknown;
  readonly cells: readonly {
    readonly target: Agent.CellTarget;
    readonly patches: readonly DraftPatch[];
  }[];
};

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
  derived?: Derived;
  alternatives?: DesignAlternatives["Service"];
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
  readonly #registry: Registry;
  #tail = Promise.resolve();
  #lineageBlocked = false;
  readonly #heldLineage = new Map<string, SaveAsOccupied>();
  readonly #listeners = new Set<(event: RouteWorkspaceEvent) => void>();
  private readonly options: RouteWorkspaceOptions;
  constructor(options: RouteWorkspaceOptions) {
    this.options = options;
    const derived = options.derived ?? (() => []);
    this.#registry = new Registry(derived);
    options.workRoutes.derive((route) => {
      const found = derived().find(({ spec }) => spec.route === route);
      return found && rulesOf(found);
    });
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
    const unregister = this.options.workRoutes.register(route, rulesOf(registration));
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

  closed(workRoute: string): string | undefined {
    return this.#registry.get(workRoute)?.closed;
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
        const doc = this.options.workRoutes.read(record.route, record.doc).doc;
        return [
          {
            id: Agent.workKey(scope),
            scope,
            route: record.route,
            title: spec?.title ?? record.route,
            revision: doc === null ? null : record.revision,
            state: !spec
              ? ("unregistered" as const)
              : doc === null
                ? ("unreadable" as const)
                : ("ready" as const),
            unfinished: spec ? workCounts(doc, spec.editable ?? []).unfinished : 0,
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
    const spec = this.#registry.get(route)?.spec;
    if (scope.route !== route) return null;
    return this.#serialized(async () => {
      const envelope = await this.#load(scope, spec, view);
      if (!envelope) return null;
      return {
        ...(view && { history: await this.#history(scope, envelope.revision) }),
        route,
        title: spec?.title ?? route,
        description: spec?.description ?? "",
        doc: structuredClone(envelope.doc),
        problems: envelope.problems,
        revision: envelope.revision,
        handle: Agent.workHandle(scope, envelope.revision),
        schemaVersion: spec?.schemaVersion ?? null,
        schema: spec ? toJsonSchema(spec.schema) : null,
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
  write(
    scope: WorkKey,
    route: string,
    writer: Writer,
    input: WorkWrite,
    recorded?: unknown,
    standing = false,
  ) {
    return this.#apply(scope, route, writer, input, false, undefined, recorded, standing);
  }
  stage(
    drafts: readonly StagedDraft[],
    writer: Writer,
    gesture: {
      readonly id: string;
      readonly label?: string;
      readonly asked?: true;
      readonly standing?: (route: string) => boolean;
    },
    alternative?: { id: string },
  ): Promise<Agent.CellEditResult> {
    const no = (
      error: string,
      cells: Agent.CellRefusal[],
      stale = false,
      hint = "Read the named cells again.",
    ): Agent.CellEditResult => ({
      ...refuse("refused", error, hint, stale ? "stale_revision" : undefined),
      cells,
    });
    const by = workAuthor(writer.caller)?.by;
    if (!by) return Promise.resolve(no("Work needs an identified writer", []));
    return this.#serialized(async () => {
      const alternatives = this.options.alternatives;
      const failed = (reason: string) =>
        no(
          reason,
          drafts.flatMap(({ cells }) => cells.map(({ target }) => ({ target, reason }))),
        );
      if (alternative && !alternatives) return failed("Alternative storage is unavailable");
      const loaded =
        alternative &&
        alternatives &&
        (await this.options.run(Effect.result(alternatives.get(alternative.id))));
      if (loaded?._tag === "Failure") return failed(loaded.failure.message);
      const branch = loaded?.success;
      const held = [];
      for (const draft of drafts) {
        const registration = this.#registry.get(draft.key.route);
        if (branch && (draft.key.binding !== "document" || draft.key.target !== branch.document))
          return failed("The alternative is of another document");
        const doc =
          branch &&
          (branch.docs.find(({ key }) => Agent.workKey(key) === Agent.workKey(draft.key))?.doc ??
            this.options.workRoutes.defaults(draft.key.route));
        const envelope =
          registration &&
          (branch
            ? { revision: branch.revision, stored: doc, doc, problems: [] }
            : await this.#load(draft.key, registration.spec));
        if (!envelope)
          return no(
            `No Work is registered for '${draft.key.route}'`,
            draft.cells.map(({ target }) => ({ target, reason: "No draft holds this cell" })),
          );
        const basis = draft.basis?.(envelope.stored);
        const stored =
          basis === undefined ? envelope.stored : { ...(envelope.stored as object), basis };
        held.push({ draft, registration, envelope: { ...envelope, stored } });
      }
      const stale: Agent.CellRefusal[] = [];
      const staleRoutes = new Set<string>();
      for (const { draft, envelope } of held) {
        if (draft.seen === envelope.revision) continue;
        const hit = await this.#staleCells(draft, envelope, by, Boolean(branch));
        if (hit.length)
          (stale.push(...hit),
            staleRoutes.add(`route:${draft.key.route} (now revision ${envelope.revision})`));
      }
      if (stale.length)
        return no(
          "A cell's draft changed. Nothing was staged.",
          stale,
          true,
          `Read ${[...staleRoutes].join(" and ")} again and resend your edits with that revision as expectedRevision.`,
        );
      const puts = [];
      for (const { draft, registration, envelope } of held) {
        const route = draft.key.route;
        const patched = (patches: readonly DraftPatch[]) =>
          applyPatches(
            envelope,
            {
              by,
              gesture: gesture.id,
              trusted: false,
              permission: gesture.asked
                ? "asked"
                : gesture.standing?.(route)
                  ? "standing"
                  : undefined,
            },
            patches,
            (next) =>
              this.options.workRoutes.check(
                route,
                next,
                envelope.revision > 0 ? envelope.stored : undefined,
              )?.message ?? null,
          );
        const patches = draft.cells.flatMap((cell) => cell.patches);
        const applied = patched(patches);
        const named = (error: string, reason: string) => {
          const alone = draft.cells.flatMap(({ target, patches: own }) => {
            const single = patched(own);
            return single.ok ? [] : [{ target, reason: single.hint }];
          });
          return no(
            error,
            alone.length ? alone : draft.cells.map(({ target }) => ({ target, reason })),
          );
        };
        const refusal = registration.refuses?.(draft.key, writer.caller);
        if (refusal) return named(refusal, refusal);
        if (!applied.ok)
          return named("A cell does not take its value. Nothing was staged.", applied.hint);
        const parsed = usable(
          registration.spec,
          this.options.workRoutes.read(route, applied.doc).doc,
        );
        const closed = await registration.admit?.(
          parsed,
          patches.filter((patch) => !("review" in patch)),
          {
            scope: draft.key,
            by,
            prior: envelope.doc,
          },
        );
        if (closed) return named(closed.agentHint, closed.agentHint);
        puts.push({
          key: draft.key,
          update: {
            doc: parsedEdits(envelope.stored, applied.doc, parsed),
            expectedRevision: envelope.revision,
            kind: "apply" as const,
            press: gesture.id,
            label: gesture.label,
          },
        });
      }
      if (branch && alternatives && alternative) {
        const revised = await this.options.run(
          Effect.result(
            alternatives.revise(
              alternative.id,
              {
                expectedDocument: branch.document,
                expectedRevision: branch.revision,
                work: puts.map(({ key, update }) => ({ key, doc: update.doc })),
              },
              writer,
            ),
          ),
        );
        if (revised._tag === "Failure") return failed(revised.failure.message);
        return {
          ok: true,
          gestureId: gesture.id,
          drafts: puts.map(({ key }) => Agent.workHandle(key, revised.success.revision)),
        };
      }
      const outcome = await this.options.run(
        Effect.result(this.options.workWrite.putAll(puts, writer)),
      );
      if (outcome._tag === "Failure")
        return no(
          outcome.failure.message,
          drafts.flatMap(({ cells }) =>
            cells.map(({ target }) => ({ target, reason: outcome.failure.message })),
          ),
        );
      for (const { key, revision } of outcome.success) this.#announce(key, revision);
      return {
        ok: true,
        gestureId: gesture.id,
        drafts: outcome.success.map(({ key, revision }) => Agent.workHandle(key, revision)),
      };
    });
  }
  async #staleCells(draft: StagedDraft, env: DocumentState, by: Agent.WorkAuthor, alt: boolean) {
    const reason = `Its draft moved to r${env.revision} after you read r${draft.seen}`;
    const all = () => draft.cells.map(({ target }) => ({ target, reason }));
    if (alt || by !== "human" || draft.key.route !== Agent.PARAMETER_VALUES_ROUTE) return all();
    if (draft.seen < 0 || draft.seen > env.revision) return all();
    const scopes = draft.cells.map(({ patches }) => {
      const p = patches.length === 1 ? patches[0]! : null;
      if (!p || "review" in p || !("value" in p) || !isRecord(p.value)) return null;
      const v = p.value;
      const ok =
        p.path.length === 2 && p.path[0] === "targets" && isRecord(v.edit) && !("delete" in v.edit);
      return ok ? { path: p.path, sib: v } : null;
    });
    if (scopes.some((s) => !s)) return all();
    const { run, workRead } = this.options;
    const h = await run(
      Effect.result(workRead.history(draft.key).pipe(Effect.provide(FeedDepsNoopLayer))),
    );
    if (h._tag !== "Success") return all();
    const revs = h.success.filter((e) => e.revision > draft.seen && e.revision <= env.revision);
    const span = env.revision - draft.seen;
    if (revs.length !== span || revs.some((e, i) => e.revision !== draft.seen + i + 1))
      return all();
    const pre = (a: readonly unknown[], b: readonly unknown[]) =>
      a.length <= b.length && a.every((s, i) => String(s) === String(b[i]));
    const changes = revs.flatMap((e) => e.record.changes);
    return draft.cells.flatMap(({ target }, i) => {
      const { path, sib } = scopes[i]!;
      return changes.every((c) => {
        if (c.path[0] === "basis") return c.before === undefined;
        if (!pre(path, c.path)) return !pre(c.path, path);
        const tail = c.path.slice(path.length);
        const head = String(tail[0]);
        if (tail.length === 1 && head === "suggestion") return true;
        if (tail.length === 1 && head === "edit") return c.before == null && c.after == null;
        if (c.before !== undefined || !["target", "name", "observed"].includes(head)) return false;
        let v: unknown = sib;
        for (const k of tail)
          v = isRecord(v) && Object.hasOwn(v, String(k)) ? v[String(k)] : undefined;
        return Agent.canonicalRouteInput(c.after) === Agent.canonicalRouteInput(v);
      })
        ? []
        : [{ target, reason }];
    });
  }
  async #apply(
    scope: WorkKey,
    route: string,
    writer: Writer,
    input: WorkWrite,
    trusted: boolean,
    receiptId?: string,
    recorded?: unknown,
    standing = false,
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
    const refusal = registration.refuses?.(scope, writer.caller);
    if (refusal) return refuse("refused", refusal, refusal);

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
            `Work moved to revision ${envelope.revision} since you read it.`,
            `Read route:${route} again and resend your edits with expectedRevision: ${envelope.revision}.`,
            "stale_revision",
          ),
          revision: envelope.revision,
        };
      if (input.asked && patches.some(({ path }) => path.at(-1) !== "edit"))
        return refuse("refused", "Name each requested edit", "Patch the named cell's edit.");
      const applied = applyPatches(
        envelope,
        {
          by,
          trusted,
          recorded,
          permission: input.asked ? "asked" : standing ? "standing" : undefined,
          ...(press && { gesture: press }),
        },
        patches,
        (next) =>
          this.options.workRoutes.check(
            route,
            next,
            envelope.revision > 0 ? envelope.stored : undefined,
          )?.message ?? null,
      );
      if (!applied.ok) return applied;
      const parsed = usable(
        registration.spec,
        this.options.workRoutes.read(route, applied.doc).doc,
      );
      const refusal = await registration.admit?.(parsed, patches, {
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
            doc: parsedEdits(envelope.stored, applied.doc, parsed),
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
    return this.#written(scope, outcome.success.revision, outcome.success.doc);
  }

  async #written(
    scope: WorkKey,
    revision: number,
    doc: unknown,
  ): Promise<Agent.RouteStateWriteResult> {
    const spec = this.#registry.get(scope.route)?.spec;
    const reading = this.options.workRoutes.read(scope.route, doc);
    const { acks } = await this.#history(scope, revision);
    this.#announce(scope, revision);
    return {
      ok: true,
      revision,
      doc: usable(spec, reading.doc),
      problems: reading.problems,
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
          "Read the Work again and resend with its revision as expectedRevision.",
          "stale_revision",
        );
      if (next.refusal) return refuse("refused", next.refusal, STAGE_EARLIER);
      if ("homeWrite" in next.ref && undoHome) return undoHome(next.ref);
      if (!next.plan) throw Error("Missing Work step");
      for (const { key } of next.plan) {
        const refusal = this.#registry.get(key.route)?.refuses?.(key, writer.caller);
        if (refusal) return refuse("refused", refusal, refusal);
      }
      const outcome = await this.options.run(
        Effect.result(
          this.options.workWrite.undoAll(
            next.plan.map(({ key, head, revisions }) => ({
              key,
              revisions,
              expectedRevision: head,
            })),
            writer,
          ),
        ),
      );
      if (outcome._tag === "Failure")
        return refuse("refused", outcome.failure.message, STAGE_EARLIER);
      let result: Agent.RouteStateWriteResult | undefined;
      for (const { key, revision, doc } of outcome.success)
        result = await this.#written(key, revision, doc);
      return result;
    });
  }

  validateSeed(scope: WorkKey, seed: unknown, writer: Writer): unknown {
    const author = workAuthor(writer.caller);
    if (!author) throw Error("Work needs an identified writer");
    const registration = this.#registry.get(scope.route);
    if (!registration) throw Error(`Unknown Work route ${scope.route}`);
    const refusal = registration.refuses?.(scope, writer.caller);
    if (refusal) throw Error(refusal);
    checkInput([], seed, "seed");
    return registration.spec.schema.parse(
      stampChanges(seed, undefined, {
        by: author.by,
        base: 0,
        at: new Date().toISOString(),
        trusted: false,
      }),
    );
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
    spec: RouteStateSpec<z.ZodType> | undefined,
    create = true,
  ): Promise<DocumentState | null> {
    await this.ready;
    const held = await this.options.run(
      this.options.workRead.get(scope).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    if (held.revision > 0) return { ...held, doc: usable(spec, held.doc) };
    const doc = create ? spec?.schema.safeParse({}).data : undefined;
    return doc === undefined ? null : { revision: 0, stored: doc, doc, problems: [] };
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

const usable = (spec: RouteStateSpec<z.ZodType> | undefined, doc: unknown) =>
  spec && doc !== null ? spec.schema.parse(doc) : doc;

const strictSchema = (spec: RouteStateSpec<z.ZodType>) =>
  spec.schema instanceof z.ZodObject ? spec.schema.strict() : spec.schema;

const workProblems = (spec: RouteStateSpec<z.ZodType>, doc: unknown): WorkProblem[] => [
  ...schemaProblems(strictSchema(spec), doc),
  ...unstampedEdits(doc).map((path) => ({ path, message: "Staged Work has no caller stamp" })),
];

function unstampedEdits(node: unknown, path: Agent.WorkPath = []): Agent.WorkPath[] {
  if (!isRecord(node)) return [];
  const { edit } = node;
  if (path.length && isRecord(edit) && (Object.hasOwn(edit, "value") || edit.delete === true))
    return typeof edit.by === "string" ? [] : [[...path, "edit"]];
  return Object.entries(node).flatMap(([key, value]) => unstampedEdits(value, [...path, key]));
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
