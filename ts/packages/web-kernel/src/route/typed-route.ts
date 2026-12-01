import type {
  HostRouteModule,
  Immutable,
  RouteGraphWire as RouteGraphJson,
  RouteStatePatch,
  ReadingState,
  Present,
  InvocationToken,
  EntryContract,
  Many,
} from "@pe/agent-contracts";
import { spellingOf } from "@pe/agent-contracts";
import { subjectOf, type SubjectRefCode } from "@pe/agent-contracts/subject-ref";
export { oneName, nameOf } from "@pe/agent-contracts/subject-ref";
import { picturePose, type HostRead } from "@pe/agent-contracts/route";
import type { PlanHandle as importPlanHandle } from "@pe/kit/lang/write-action";
import { z } from "zod";
import type { Publication } from "@pe/agent-contracts/value";
// The command half of the handles only: `handle.ts` also holds the native catalog, which no Pod bundle may reach.
import {
  handle,
  type CommandHandle,
  type Effect,
  type InputOf,
} from "@pe/agent-contracts/command-handle";
/** A Pod declares its verbs with this: the same mint the builtin routes take from the contracts package. */
export { handle };
import type { KernelVerbKey } from "./slots/findings/index.ts";
import { linkRouteGates } from "@pe/agent-contracts/route-kernel-data";
import {
  pictureSlotData,
  sheetSlotData,
  writesRevit,
  SHEET_COMMANDS,
} from "@pe/agent-contracts/slots";

// The generated table is data only: no command schema reaches the browser or a Pod bundle. The host decodes inputs.
import { commandCatalogAxes } from "@pe/agent-contracts/command-axes";
import { fillBody, scrollBody } from "./body.ts";
export { scrollBody, fillBody, type Body, type BodyKind } from "./body.ts";

import type { AdmittedPage, DrawPage, Fields, Page, QueryFields } from "./page.ts";
export {
  focusField,
  localPage,
  type AdmittedPage,
  type DrawPage,
  type Fields,
  type Page,
  type QueryFields,
} from "./page.ts";
import type {
  PlanCell,
  Presentation,
  ResolvedRouteTarget,
  RouteTargetPolicy,
  Specification,
} from "./specification.ts";
export {
  ownsDocument,
  type Owners,
  type RouteTargetPolicy,
  type Specification,
} from "./specification.ts";
/** Field names and values come from the same declaration, never a free-form predicate id. */
export const when = <const F extends Fields, K extends keyof F & string>(
  fields: F,
  key: K,
  value: NoInfer<z.output<F[K]["schema"]>> & string,
) => {
  fields[key]!.schema.parse(value);
  return { field: key, value };
};
export function gateActive(
  condition: string | import("@pe/agent-contracts").GateWhen,
  page: Readonly<Record<string, unknown>>,
  subject?: string,
): boolean {
  if (typeof condition === "object") return page[condition.field] === condition.value;
  if (condition !== "subject") return false;
  const held = subject ? page[subject] : undefined;
  return (
    typeof held === "object" &&
    held !== null &&
    (("kind" in held && held.kind === "all") ||
      ("ids" in held && Array.isArray(held.ids) && held.ids.length > 0))
  );
}
/** Only panes surviving gates own demand; shared reads stay alive while any visible pane uses them. */
export function visibleReads(spec: TypedRoute["spec"], page: AdmittedPage) {
  const active = new Set<HostRead>(Object.values(spec.reads ?? {}));
  for (const pane of Object.values(spec.panes)) {
    if (pane.when && !gateActive(pane.when, page, spec.subject?.field)) continue;
    const read = pane.read ?? spec.core;
    if (read) active.add(read);
  }
  const subjectRead = spec.subject ? (spec.subject.read ?? spec.core) : undefined;
  if (subjectRead) active.add(subjectRead);
  return active;
}
/** The text keys of a subject set of plain refs (system name, workspace id); a tuple key, placement or sub is not a name and throws. */
export const namesOf = (value: Many<SubjectRefCode>): string[] | "all" =>
  value.kind === "all"
    ? "all"
    : value.ids.map((id) => {
        const { key, placement, sub } = subjectOf(id);
        if (typeof key !== "string" || placement !== undefined || sub !== undefined)
          throw Error(`namesOf: ${id} is not a plain text-keyed subject`);
        return key;
      });
/** A value-less reading state: reading, refused, or not yet run. */
export type Absent = Exclude<ReadingState<unknown>, { value: unknown }>;
/** The value a reading state holds; undefined when it is value-less. */
export const valueOf = <T>(state: ReadingState<T> | undefined): Immutable<T> | undefined =>
  state && "value" in state ? state.value : undefined;
/** The shell's words for a reading or Work state that is not ready. */
export const reasonOf = (state: ReadingState<unknown>): string =>
  "reason" in state && state.reason
    ? state.reason
    : state.state === "not-yet-run"
      ? "Work begins with the first edit"
      : "Reading...";
/** Why a reading or Work state is not ready; null when it is. */
export const refusalOf = (state: ReadingState<unknown>): string | null =>
  state.state === "ready" ? null : reasonOf(state);
export type EditHistory = { label: string; [key: string]: unknown };
export type EditFailure = { code: string; message: string } | null;
export type CellFacts = Pick<
  import("@pe/kit/lang/cell").HandleCellProps,
  "model" | "source" | "options" | "parse" | "format"
> & { baseline?: unknown; readOnly?: boolean };
export interface OwnedCell {
  readonly facts: CellFacts;
  readonly freshness: "current" | "stale" | "never";
  accept(history?: EditHistory): Promise<EditFailure>;
  deny(history?: EditHistory): Promise<EditFailure>;
  readonly owner: { route: string; label: string };
  readonly value: import("@pe/agent-contracts").CellLike;
  readonly refusal: string | null;
  transitions(history?: EditHistory): import("@pe/kit/lang/cell").CellTransition[];
  stage(value: unknown, history?: EditHistory): Promise<EditFailure>;
  clear(history?: EditHistory): Promise<EditFailure>;
  delete(history?: EditHistory): Promise<EditFailure>;
}
export interface EditableCells<W, Edit> {
  readonly doc: Immutable<W> | null;
  readonly basis: InvocationToken | null;
  /** Work readiness as one reading state: `ready` is editable, absent Work is `not-yet-run`. */
  readonly state: ReadingState<W>;
  owner(path: readonly string[]): { route: string; label: string };
  at(path: readonly [string, ...string[]], owner?: string, facts?: CellFacts): OwnedCell;
  label(input: Edit, label: string): string;
  edit(input: Edit, history?: EditHistory): Promise<EditFailure>;
  /** Mixed claim edits still use multiple paths; retire with their drawing adapters in wave 4. */
  patch(patches: readonly RouteStatePatch[], history?: EditHistory): Promise<EditFailure>;
}
export type PaneBindings = {
  selected?: readonly import("@pe/kit/lang/attention").SubjectKey[];
  members?: import("@pe/kit/lang/attention").Members;
  observation?: import("../revit/observation.tsx").NativeObservation;
};
export interface DrawContext<D, F extends Fields, W, Edit, V extends AnyVerbs = AnyVerbs> {
  readonly target: import("@pe/agent-contracts").ExecutionTarget | null;
  /** A second reading; the body narrows on `"value" in` and draws `absent(state)` otherwise. */
  read<R extends HostRead>(read: R): ReadingState<ReadData<R>>;
  /** The pane's own read, always present: the shell draws reading, refused and not-yet-run before `draw` runs. */
  readonly value: Present<D> & { readonly publication: Immutable<Publication<D>["value"]> };
  /** The shell's one line for a value-less state. */
  absent(state: Absent): import("react").ReactNode;
  readonly page: DrawPage<F>;
  readonly selection: { read(): Page<F>["selected"]; set(value: Page<F>["selected"]): unknown };
  readonly cells: EditableCells<W, Edit>;
  refresh(read?: HostRead): void;
  /** A verb this route declared, or one of the kernel's. A property, not a method: an id the route
   *  did not declare fails `tsc` where the route names the body that asks for it. */
  readonly verb: <K extends keyof (V & KernelVerbs)>(id: K) => (V & KernelVerbs)[K];
}
/** What every verb says of itself, whichever door it goes through. */
export interface VerbFacts {
  readonly label: string;
  readonly effect: Effect;
  readonly pending: boolean;
  readonly refusal: string | null;
  readonly failure: string | null;
}
/** A verb whose handle has no plan: one press, one send. */
export interface RunVerb extends VerbFacts {
  run(input?: unknown): Promise<unknown>;
}
/** A verb whose handle has a plan: it is reviewed, so it has no `run`. */
export interface PlannedVerb extends VerbFacts, importPlanHandle {
  readonly pending: boolean;
  readonly refusal: string | null;
  readonly failure: string | null;
  plan(input?: unknown): Promise<unknown>;
  apply(): Promise<unknown>;
}
export type VerbHandle = RunVerb | PlannedVerb;
type KernelVerbs = Readonly<Record<KernelVerbKey, RunVerb>>;
/** A body's verbs, named apart from the route declaration (`ContextOf`): the ids it runs, the ids it plans. */
export type Verbs<Run extends string = never, Plan extends string = never> = Readonly<
  Record<Run, RunVerb>
> &
  Readonly<Record<Plan, PlannedVerb>>;
type AnyVerbs = Readonly<Record<string, VerbHandle>>;
type VerbScope = { page: unknown; value: unknown; doc: unknown };
/** What a verb's `input` and `present` see: the Page, the target, the route's own Work and core Value. */
export type VerbContext<C extends VerbScope = { page: AdmittedPage; value: any; doc: any }> = {
  readonly page: C["page"];
  readonly target: import("@pe/agent-contracts").ExecutionTarget | null;
  readonly work: import("@pe/agent-contracts").WorkHandle | null;
  readonly value: C["value"] | undefined;
  readonly doc: C["doc"] | undefined;
};
/** The mount binds the Work handles; a verb supplies the rest of its handle's input. */
type Unbound<I> = I extends object ? Omit<I, "work" | "readWorks"> : I;
/**
 * A verb: a command handle placed on a route (ADR 0042). Its plan decides whether it is reviewed, so a
 * handle with a plan must say how its review reads; its effect decides which door it goes through.
 * Without `input`, what the press supplies is the input.
 */
export type VerbDecl<C extends VerbScope, H extends CommandHandle = CommandHandle> = {
  readonly handle: H;
  readonly label: string;
  readonly input?: (ctx: VerbContext<C>, supplied?: any) => Unbound<InputOf<H>>;
  /** A cell the Plan gesture can choose unambiguously. Stage it through Work before issuing the Read. */
  readonly stageForPlan?: (ctx: VerbContext<C>) => PlanCell | undefined;
} & (CommandHandle extends H
  ? // A handle whose key is erased (a mounted spec declared again) keeps whatever it had.
    {
      present?(
        result: unknown,
        ctx: VerbContext<C> & { readonly value: C["value"]; readonly doc: C["doc"] },
      ): Presentation;
    }
  : H extends { plan: object }
    ? {
        present(
          result: unknown,
          ctx: VerbContext<C> & { readonly value: C["value"]; readonly doc: C["doc"] },
        ): Presentation;
      }
    : { present?: never });
/** A declared verb as the shell holds it, whatever its handle. */
export type AnyVerb = {
  readonly handle: CommandHandle;
  readonly label: string;
  input?(ctx: VerbContext, supplied?: unknown): unknown;
  stageForPlan?(ctx: VerbContext): PlanCell | undefined;
  present?(result: unknown, ctx: VerbContext): Presentation;
};
export type ReadData<R extends HostRead> = NonNullable<z.output<R["output"]>["value"]>["data"];
/** The verbs a pane places: the ones its body draws, then the ones in its head and foot slots. */
export const paneVerbs = (pane: {
  verbs?: readonly string[];
  slots?: { head?: readonly unknown[]; foot?: readonly unknown[] };
}): string[] => [
  ...(pane.verbs ?? []),
  ...[...(pane.slots?.head ?? []), ...(pane.slots?.foot ?? [])].filter(
    (item): item is string => typeof item === "string",
  ),
];
/** The shell executes this typed module. Data is a one-way discovery/host admission projection. */
export function route<
  D,
  const F extends Fields,
  W extends z.ZodObject,
  Edit extends z.ZodType,
  const Reads extends Readonly<Record<string, HostRead>>,
  SubjectRead extends HostRead,
  const Q extends QueryFields = {},
  const V extends Readonly<Record<string, CommandHandle>> = {},
>(spec: Specification<D, F, W, Edit, Reads, SubjectRead, Q, V> & RouteTargetPolicy) {
  const edits = spec.edits;
  const declared = edits?.work;
  const work = !declared
    ? undefined
    : "schema" in declared
      ? declared
      : {
          route: spec.key,
          title: spec.name,
          description: declared.description ?? spec.directory.summary,
          schema: declared,
          schemaVersion: 1,
        };
  const owners =
    work && edits ? { ...edits.owners, [work.route]: { state: work, value: edits.value } } : {};
  const sheet = spec.sheet ? sheetSlotData(spec.sheet) : undefined;
  // ADR 0035 rules 2, 3 and 8: a filled sheet, goal or picture slot is a kernel-drawn pane and, for a sheet that writes Revit,
  // the one sheet pair as the route's `sheet` verb. A route that declares either itself keeps its own.
  const declaredVerbs: Readonly<Record<string, AnyVerb>> = spec.verbs ?? {};
  const sheetVerb: Readonly<Record<string, AnyVerb>> =
    sheet &&
    writesRevit(sheet) &&
    !Object.values(declaredVerbs).some((verb) => verb.handle.key === SHEET_COMMANDS.apply)
      ? {
          sheet: {
            handle: handle(SHEET_COMMANDS.apply),
            label: "Write to Revit",
            present: (result: unknown) => {
              const writes =
                typeof result === "object" &&
                result !== null &&
                "writes" in result &&
                Array.isArray(result.writes)
                  ? result.writes.length
                  : 0;
              return `Write ${writes} parameter value${writes === 1 ? "" : "s"} to Revit`;
            },
          },
        }
      : {};
  // Drawn once: a verb is on the band or in exactly one pane. The kernel's sheet verb is the band's.
  const band: readonly string[] = [...(spec.band ?? []), ...Object.keys(sheetVerb)];
  const placed = [...band, ...Object.values(spec.panes).flatMap(paneVerbs)];
  const verbTable: Readonly<Record<string, AnyVerb>> = { ...declaredVerbs, ...sheetVerb };
  for (const id of placed)
    if (!Object.hasOwn(verbTable, id))
      throw Error(`Route ${spec.key}: "${id}" is placed but is not a declared verb`);
  // A slot holds one press; a reviewed verb draws its review where its plan reads, never in a slot.
  for (const pane of Object.values(spec.panes))
    for (const id of paneVerbs({ slots: pane.slots }))
      if (verbTable[id]?.handle.plan)
        throw Error(`Route ${spec.key}: verb "${id}" has a review, so no pane slot holds it`);
  // A link reveals one of this route's own panes. ponytail: checked when the route is declared, not
  // by the compiler: `Reads` (the pane keys) widens to `string` on routes like chat, and a key generic
  // inferred beside it broke pane inference. A typed key needs the pane keys as their own generic.
  for (const pane of Object.values(spec.panes))
    for (const item of [...(pane.slots?.head ?? []), ...(pane.slots?.foot ?? [])])
      if (
        typeof item !== "string" &&
        item.reveals !== undefined &&
        !Object.hasOwn(spec.panes, item.reveals)
      )
        throw Error(
          `Route ${spec.key}: link "${item.label}" reveals "${item.reveals}", no pane of this route`,
        );
  for (const id of Object.keys(verbTable)) {
    const places = placed.filter((at) => at === id).length;
    if (places !== 1)
      throw Error(
        `Route ${spec.key}: verb "${id}" is ${places ? "placed more than once" : "in neither the band nor a pane"}; place it in the band or in exactly one pane`,
      );
  }
  // The shell draws a kernel pane (`typed-shell.tsx`, `kernel`): a route module, and a Pod bundle, carries no React.
  // The sheet pane reads the core, as a declared pane does by default (`defaults.ts`): its cells and empty state take that read.
  const kernelPanes = {
    ...(spec.sheet && !Object.values(spec.panes).some((p) => p.kernel === "sheet")
      ? {
          sheet: {
            title: "Sheet",
            purpose: "Edit the bound cells",
            read: spec.core,
            kernel: "sheet",
            body: "scroll",
            draw: () => scrollBody(null),
          },
        }
      : {}),
    ...(spec.goal && !("goal" in spec.panes)
      ? {
          goal: {
            title: "Unresolved",
            purpose: "What is left before the answer",
            read: spec.goal,
            kernel: "goal",
            body: "scroll",
            draw: () => scrollBody(null),
          },
        }
      : {}),
    // The picture fills its pane and reads the core, whose evaluation is the capture's revision.
    ...(spec.picture && !Object.values(spec.panes).some((p) => p.kernel === "picture")
      ? {
          picture: {
            title: "Picture",
            purpose: "See the subject in the model",
            read: spec.core,
            kernel: "picture",
            body: "fill",
            draw: () => fillBody(null),
          },
        }
      : {}),
  } as unknown as Specification<D, F, W, Edit, Reads, SubjectRead, Q, V>["panes"];
  // The pose is the kernel's: a declared picture brings its fields, so the pane the kernel adds can draw for a
  // route that named none. A route's own field under a pose name would be drawn as the pose, so it is refused.
  const own: Fields = { ...spec.query, ...spec.fields };
  const pose: Fields = spec.picture ? picturePose : {};
  const clash = Object.keys(pose).find((key) => own[key] && own[key] !== pose[key]);
  if (clash)
    throw Error(
      `Route ${spec.key}: field "${clash}" is the picture's pose; spread picturePose or rename it`,
    );
  const pageFields = { ...pose, ...own };
  // `query` fields mount as Page fields: the shell reads one field table (rule 1: `query` holds what no slot does).
  const declaration: Specification<D, F, W, Edit, Reads, SubjectRead, Q, V> = spec;
  const normalized = {
    ...declaration,
    fields: pageFields,
    needs: spec.needs ?? "project",
    verbs: verbTable,
    band,
    panes: { ...spec.panes, ...kernelPanes },
    edits: work && edits ? { ...edits, work, owners } : undefined,
  };
  const schemas: Record<string, z.ZodType> = { none: z.strictObject({}) };
  if (work && edits) {
    schemas.work = work.schema;
    schemas.historyDetail =
      edits.history instanceof z.ZodObject ? edits.history.omit({ label: true }) : edits.history;
  }
  const fields: Record<string, RouteGraphJson["fields"][string]> = {};
  const fieldSchemas: Record<string, string> = {};
  for (const [key, field] of Object.entries(pageFields)) {
    let schema = key;
    while (Object.hasOwn(schemas, schema)) schema = `page:${schema}`;
    fieldSchemas[key] = schema;
    schemas[schema] = field.schema;
    fields[key] = {
      role: field.role === "subject" ? "query" : field.role,
      schema,
      codec: key,
      ...(field.initial === undefined ? {} : { initial: field.initial }),
      share: field.share !== false,
      agent: spec.agent === false ? "none" : "set",
      // The same declaration the builtin address table reads (`document: true`).
      ...(field.target ? { document: true as const } : {}),
      ...(field.codec ? {} : { link: spellingOf(field.schema) }),
    };
  }
  const readIds = new Map<HostRead, string>();
  if (spec.core) readIds.set(spec.core, "value");
  if (spec.goal && !readIds.has(spec.goal)) readIds.set(spec.goal, "goal");
  for (const [id, read] of Object.entries(spec.reads ?? {}))
    if (!readIds.has(read)) readIds.set(read, id);
  for (const [id, pane] of Object.entries(normalized.panes))
    if (pane.read && !readIds.has(pane.read)) readIds.set(pane.read, id);
  const subjectRead = spec.subject ? readIds.get(spec.subject.read ?? spec.core!) : undefined;
  if (spec.subject && !subjectRead) throw Error("Subject read must be declared by the route");
  if (spec.subject)
    fields[spec.subject.field] = {
      ...fields[spec.subject.field],
      role: "subject",
      schema: fieldSchemas[spec.subject.field]!,
      codec: spec.subject.field,
      initial: spec.fields[spec.subject.field]!.initial,
      share: true,
      agent: spec.agent === false ? "none" : "set",
      cardinality: "many",
      picker: { reading: subjectRead!, options: "subject" },
    };
  fields.selected = { role: "selection", kinds: ["focus"] };
  const readings: Record<string, RouteGraphJson["readings"][string]> = {};
  for (const [read, id] of readIds)
    readings[id] = {
      kind: "use",
      entry: read.key,
      demand: "visible",
      retain: { evidence: "scope", resource: "scope" },
      refresh: "dependencies",
      deps: { page: Object.keys(fields), work: [], readings: [] },
    };
  const verbs: RouteGraphJson["verbs"] = Object.fromEntries(
    Object.entries(verbTable).map(([id, verb]) => [
      id,
      {
        entry: verb.handle.key,
        label: verb.label,
        effect: verb.handle.effect,
        review: verb.handle.plan ? "shown" : "none",
      },
    ]),
  );
  const data: RouteGraphJson = {
    version: 1,
    key: spec.key,
    address: spec.address ?? `/${spec.key}`,
    name: spec.name,
    directory: spec.directory,
    capabilities: [
      ...(work ? ["work" as const] : []),
      ...(Object.keys(verbs).length ? ["native-write" as const] : []),
      ...(["document", "project", "family"].includes(normalized.needs)
        ? ["geometry" as const]
        : []),
    ],
    fields,
    ...(spec.subject
      ? {
          subject: {
            field: spec.subject.field,
            noun: spec.subject.noun,
            pane: spec.subject.pane,
            roster: subjectRead!,
            detail: subjectRead!,
          },
        }
      : {}),
    ...(work
      ? {
          historyDetail: "historyDetail",
          work: { schema: "work", route: work.route, version: work.schemaVersion ?? 1 },
        }
      : {}),
    workFields: Object.fromEntries(
      Object.entries(work?.schema.shape ?? {}).flatMap(([key, schema]) => {
        const meta = (schema as z.ZodType).meta();
        return meta?.title ? [[key, { label: meta.title, internal: meta.internal === true }]] : [];
      }),
    ),
    cells: {},
    panes: Object.fromEntries(
      Object.entries(normalized.panes).map(([id, p]) => [
        id,
        {
          ...(p.column === undefined ? {} : { column: p.column }),
          ...(p.width === undefined ? {} : { width: p.width }),
          ...(p.minWidth === undefined ? {} : { minWidth: p.minWidth }),
          ...(p.maxWidth === undefined ? {} : { maxWidth: p.maxWidth }),
          ...(p.height === undefined ? {} : { height: p.height }),
          ...(p.fold === undefined ? {} : { fold: p.fold }),
          ...(p.when === undefined ? {} : { when: p.when }),
          label: p.title,
          purpose: p.purpose,
          draws: p.read ? [readIds.get(p.read)!] : [],
          verbs: paneVerbs(p),
        },
      ]),
    ),
    band: [...band],
    readings,
    verbs,
    seeds: {},
    ...(sheet ? { sheet } : {}),
    ...(spec.picture ? { picture: pictureSlotData(spec.picture) } : {}),
    ...(spec.goal ? { goal: readIds.get(spec.goal)! } : {}),
    needs:
      normalized.needs === "browser" || normalized.needs === "host" ? "nothing" : normalized.needs,
    observe: [],
    resetOnTarget: [],
  };
  const gateErrors = linkRouteGates(data, schemas);
  if (gateErrors.length)
    throw Error(gateErrors.map((error) => `${error.path}: ${error.message}`).join("; "));
  const host: HostRouteModule = { data, schemas, ...(work ? { workState: work } : {}) };
  const axes: Readonly<Record<string, EntryContract["axes"]>> = commandCatalogAxes;
  const entries: Record<string, EntryContract> = Object.fromEntries([
    ...[...readIds.keys()].map((read) => [read.key, read]),
    // The linker finds a verb's entry by key; its axes are the generated table's, and no schema rides along.
    ...Object.values(verbTable)
      .flatMap((verb) => [verb.handle, ...(verb.handle.plan ? [verb.handle.plan] : [])])
      .map((h) => {
        const declared = axes[h.key];
        if (!declared) throw Error(`No generated axes for ${h.key}`);
        return [h.key, { input: z.looseObject({}), output: z.unknown(), axes: declared }];
      }),
  ]);
  return {
    spec: normalized as Omit<typeof normalized, "fields"> & { fields: F & Q } & ResolvedRouteTarget,
    data,
    host,
    entries,
  };
}
export type TypedRoute = ReturnType<
  typeof route<
    any,
    Fields,
    z.ZodObject,
    z.ZodType,
    Record<string, HostRead>,
    HostRead,
    {},
    Readonly<Record<string, CommandHandle>>
  >
>;
