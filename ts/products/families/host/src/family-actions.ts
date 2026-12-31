import * as Agent from "@pe/host-contracts/agent";
import type { CellLike } from "@pe/host-contracts/agent/draft";
import type { RouteStateSpec } from "@pe/host-contracts/agent/route-state";
import {
  type TsOnlyOperationSchemas,
  type PodMember,
  type PodMemberComposeResponse,
  type PodMemberSaveRequest,
  type PodMemberWriteRequest,
  type PodMemberWritten,
} from "@pe/host-contracts/operation-types";
import {
  RequestIdentity,
  RevitFleet,
  RevitRead,
  defineCommand,
  sameDocumentMark,
  sealedMarkProbe,
  sha256Hex,
  type BindContext,
  type HeavyReadCache,
  type HomeWrite,
  Refused,
  type StepRunner,
  type Writer,
} from "@pe/host-core";
import { HEAVY_READ_KINDS } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Clock, Effect } from "effect";
import { z } from "zod";

import { builtinTools } from "@pe/host-contracts/agent/semantic-actions";

import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  editCell,
  consumedWork,
  openProductDocument,
  productDecode,
  productIO,
  productTry,
  productWorkWrite,
  readProductWork,
  productRefusal as refused,
  stepResult,
  verifyDocumentMark,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";

import type { FamiliesReader } from "./families-reader.ts";

function editedEntries<TCell extends CellLike>(cells: Record<string, TCell>): [string, TCell][] {
  return Object.entries(cells).filter(([, cell]) => cell.edit != null);
}

type PodMemberRead = TsOnlyOperationSchemas["pod.member.read"]["response"]["Type"];

type FamilyPlanDecisionEntry = {
  familyId?: number | null;
  familyName: string;
  planHash: string;
  changes: readonly unknown[];
  runEffects: readonly unknown[];
  refusals: readonly unknown[];
};

const familiesCaptureEvidenceSchema = z.object({
  diagnostics: z.array(Agent.diagnosticSchema),
  families: z.array(
    z.object({
      familyId: z.number(),
      familyName: z.string().nullish(),
      success: z.boolean(),
      coverage: z.record(z.string(), z.string()).default({}),
      unmodeledCount: z.number().default(0),
      issues: z.array(Agent.revitDataIssueSchema).default([]),
      error: z.string().nullish(),
      run: z.string().nullish(),
    }),
  ),
});

type FamilyCellState = Agent.FamiliesRouteDocument["cells"][string];
const patchValue = (
  text: string,
  storageType: NonNullable<FamilyCellState["edit"]>["value"]["storageType"],
): string | number | boolean => {
  if (storageType === "Integer" && (text === "true" || text === "false")) return text === "true";
  if (
    (storageType === "Double" || storageType === "Integer") &&
    text.trim() !== "" &&
    Number.isFinite(Number(text))
  )
    return Number(text);
  return text;
};

function familyStagedPatch(
  cells: Record<string, FamilyCellState>,
  familyName: string,
): {
  familyName: string;
  spec: { select: { names: string[] }; patch: { types: Record<string, Record<string, unknown>> } };
  keys: string[];
} | null {
  const types: Record<string, Record<string, unknown>> = {};
  const keys: string[] = [];
  for (const [key, cell] of Object.entries(cells)) {
    const address = Agent.familyCellAddress(key);
    if (address.familyName !== familyName || !cell.edit) continue;
    const { value, unit, storageType } = cell.edit.value;
    (types[address.typeName] ??= {})[address.parameter] =
      unit === undefined ? patchValue(value, storageType) : { value, unit };
    keys.push(key);
  }
  return keys.length === 0
    ? null
    : { familyName, spec: { select: { names: [familyName] }, patch: { types } }, keys };
}

type FamilyExclusions = Record<string, { by: z.infer<typeof Agent.exclusionAuthorSchema> }>;

const familiesIncluded = (
  plan: { entries: readonly FamilyPlanDecisionEntry[] },
  excluded: FamilyExclusions,
): Record<string, string> =>
  Object.fromEntries(
    plan.entries
      .filter(
        (entry) =>
          entry.familyId != null &&
          !Object.hasOwn(excluded, entry.familyName) &&
          entry.refusals.length === 0 &&
          (entry.changes.length > 0 || entry.runEffects.length > 0),
      )
      .map((entry) => [String(entry.familyId), entry.planHash]),
  );

const familiesExcluded = (
  plan: { entries: readonly FamilyPlanDecisionEntry[] },
  excluded: FamilyExclusions,
) =>
  plan.entries.flatMap((entry) => {
    const held = Object.hasOwn(excluded, entry.familyName) ? excluded[entry.familyName] : undefined;
    return held ? [{ familyName: entry.familyName, by: held.by }] : [];
  });

const summarizeFamiliesObservation = ({
  result,
  ...reading
}: Agent.FamiliesObservation): FamiliesObservationSummary => ({
  ...reading,
  familyCount: result.families.length,
  typeCount: result.families.reduce((count, family) => count + family.typeNames.length, 0),
  issueCount: result.issues.length,
});
type FamiliesObservationSummary = Omit<Agent.FamiliesObservation, "result"> & {
  familyCount: number;
  typeCount: number;
  issueCount: number;
};

const parameterLinksDataSchema = z.object({
  profile: Agent.parameterLinkProfileSchema.nullish(),
  evaluation: Agent.parameterLinkEvaluationSchema.nullish(),
  status: Agent.parameterLinksRuntimeStatusSchema,
  profileChanged: z.boolean(),
  appliedWriteCount: z.number().int(),
});

export const parameterLinksRouteState = {
  route: "parameter-links",
  scopeKind: "document",
  title: "Parameter Links",
  description:
    "Either author stages definitions and assignments of the model-owned parameter linkage profile by id, evaluates them, and reconciles them through the host.",
  schema: Agent.parameterLinksDocumentSchema,
} satisfies RouteStateSpec<typeof Agent.parameterLinksDocumentSchema>;

const familyMemberPath = (name: string) => `${Agent.FAMILY_MEMBER_DIR}${name}.json`;

type FamilyActionKey = keyof typeof Agent.familyActions;

type Source = Agent.PodMemberSource | Agent.PodDraftSource;
type Draft = {
  source: Source;
  familyNames?: string[];
  executionOptions?: z.infer<typeof Agent.familyExecutionOptionsSchema>;
};
type Sealed = {
  specJson: string;
  source: {
    root: PodMemberComposeResponse["source"];
    dependencies: PodMemberComposeResponse["dependencies"][number][];
  };
};
type ProjectReader = {
  read(key: string, input: unknown): Effect.Effect<unknown, unknown>;
  fence(): Promise<void>;
  capturedAt: string;
  lifetime: Agent.DocumentActTarget;
  process: Agent.NativeProcess;
};
type Target = BindContext["target"];
type Opening = Effect.Success<ReturnType<typeof openProductDocument>>;

interface FamilyCommandPorts<Pods> {
  readonly fleet: RevitFleet["Service"];
  readonly revit: RevitRead["Service"];
  readonly cache: HeavyReadCache["Service"];
  readonly families?: Pick<FamiliesReader["Service"], "read" | "cancel">;
  readonly captures: {
    latestFamilies(work: Agent.WorkKey): Promise<Agent.FamiliesObservation | null>;
    saveFamiliesReadback(
      sourceId: string,
      document: Agent.DocumentKey,
      names: readonly string[],
      at: string,
      result: unknown,
    ): Promise<Agent.FamiliesObservation>;
  };
  readonly mark: ProductDocumentMark | undefined;
  readonly process: (target: Opening["target"]) => Promise<Agent.NativeProcess>;
  readonly pods: (target: Target) => Effect.Effect<Pods, Refused>;
  readonly compose: (source: Source, pods: Pods) => Effect.Effect<Sealed, Refused>;
  readonly runDirectory: (
    pod: string | null,
    pods: Pods,
  ) => Effect.Effect<{ path: string }, Refused>;
  readonly readMember: (member: PodMember, pods: Pods) => Effect.Effect<PodMemberRead, Refused>;
  readonly writeMember: (
    member: PodMemberWriteRequest | PodMemberSaveRequest,
    pods: Pods,
    by: Writer,
  ) => Effect.Effect<{ file: PodMemberWritten; home: HomeWrite; content: string }, Refused>;
  readonly writeCaptureRun: (
    pods: Pods,
    at: string,
    member: PodMemberWritten,
    operation: string,
    outputs: Record<string, string>,
  ) => Effect.Effect<string, Refused>;
  readonly publish: (
    work: Agent.WorkKey,
    by: Writer,
    receipt: string,
    patches: Agent.RouteStatePatch[],
    revision: number,
  ) => Promise<{ ok: true; revision: number } | { ok: false }>;
  readonly readWork: (work: Agent.WorkKey) => Promise<{ doc: unknown; revision: number } | null>;
}

const familiesWork = builtinTools.families.work;
const podsWork = builtinTools.pods.work;
const familyCommands = builtinTools.families.commands;
const settingsCommands = builtinTools.pods.commands;
const diagnosticLine = (d: { code: string; path: string; message: string }) =>
  `${d.code} · ${d.path} — ${d.message}`;

const sourceMember = z.strictObject({
  id: z.string(),
  path: z.string(),
  sha256: z.string(),
  bytesBase64: z.string(),
});
const decodeStrictBase64 = (value: string) => {
  if (/\s/.test(value)) throw Error("Source base64 contains whitespace");
  return Uint8Array.fromBase64(value, { lastChunkHandling: "strict" });
};
const sourceHashMatches = ({ bytesBase64, sha256 }: { bytesBase64: string; sha256: string }) => {
  try {
    return sha256Hex(decodeStrictBase64(bytesBase64)) === sha256;
  } catch {
    return false;
  }
};
export const sealedFamilySource = z.strictObject({
  root: sourceMember
    .extend({ id: z.string().nullable(), origin: z.enum(["SavedMember", "SuppliedDraft"]) })
    .refine(sourceHashMatches, "Source bytes must match their hash"),
  dependencies: z.array(
    sourceMember.refine(sourceHashMatches, "Source bytes must match their hash"),
  ),
});
const rootText = (source: Sealed["source"]) =>
  new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(decodeStrictBase64(source.root.bytesBase64))
    .replace(/^\uFEFF/, "");
const unstamped = (source: Sealed["source"]) => {
  const { $schema: _, ...rest } = JSON.parse(rootText(source));
  return Agent.canonicalRouteInput(rest);
};

const planLeaf = z.object({
  kind: z.literal("native"),
  process: Agent.nativeProcessSchema,
  planned: z.object({
    scope: Agent.appliedScopeSchema,
    excluded: z.record(z.string(), z.strictObject({ by: Agent.authorSchema })),
    familyNames: z.array(z.string()).optional(),
    written: z.array(z.string()),
  }),
  sealed: z.object({
    specJson: z.string(),
    source: sealedFamilySource,
    consumed: z
      .object({
        key: Agent.workKeySchema,
        route: z.literal("families"),
        cells: z.array(z.string()),
        patch: z.literal(true).optional(),
      })
      .nullable(),
    takenAt: z.string().nullable().optional(),
    executionOptions: Agent.familyExecutionOptionsSchema.optional(),
  }),
});
const plans = z.union([planLeaf, z.object({ kind: z.literal("batch"), items: z.array(planLeaf) })]);
type Plan = z.infer<typeof planLeaf>;

const draftSources = (doc: Agent.FamiliesRouteDocument): Draft[] => {
  const names = [
    ...new Set(editedEntries(doc.cells).map(([cell]) => Agent.familyCellAddress(cell).familyName)),
  ].sort();
  if (doc.patch.edit)
    return [{ source: doc.patch.edit.value, executionOptions: doc.executionOptions }];
  if (!names.length) throw refused("No staged family edits");
  return names.map((familyName) => ({
    source: {
      ...(doc.pod ? { pod: doc.pod } : {}),
      path: `edit/${familyName.replace(/[^\w.-]+/g, "-")}.json`,
      content: `${JSON.stringify({ $schema: "/schemas/settings/FamilyFoundry/patches.json", ...familyStagedPatch(doc.cells, familyName)!.spec }, null, 2)}\n`,
    },
    familyNames: [familyName],
    executionOptions: doc.executionOptions,
  }));
};
const sourcesFor = (sources: Draft[] | undefined, doc: Agent.FamiliesRouteDocument) =>
  Effect.try({
    try: () => sources ?? draftSources(doc),
    catch: (error) => (error instanceof Error ? refused(error.message) : refused(String(error))),
  });
const selects = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : value !== null && typeof value === "object"
      ? Object.entries(value).some(
          ([key, each]) => key.toLowerCase() !== "filtertype" && selects(each),
        )
      : typeof value === "string"
        ? value.trim() !== ""
        : Boolean(value);
const familiesToPlan = (specJson: string, asked: string[] | undefined) => {
  const entry = ([key]: [string, unknown], name: string) => key.toLowerCase() === name;
  const spec: Record<string, unknown> = JSON.parse(specJson);
  const select = Object.entries(spec).find((each) => entry(each, "select"))?.[1] ?? {};
  const active = Object.entries(select).filter(([, value]) => selects(value));
  const named = active.find((each) => entry(each, "names"))?.[1];
  const names = Array.isArray(named) ? [...new Set<string>(named)] : undefined;
  const others = active.filter((each) => !entry(each, "names")).map(([key]) => `select.${key}`);
  const beyond = names ? (asked ?? []).filter((name) => !names.includes(name)) : [];
  if (beyond.length)
    throw refused(
      `familyNames asks for ${beyond.join(", ")}, which the patch's select.names leaves out`,
    );
  if (!asked && others.length)
    throw refused(
      `This patch selects families by ${others.join(", ")}, which cannot be applied here. Name each family instead: only select.names in a staged patch, or familyNames beside a source.`,
    );
  return asked ?? names;
};
const scopedWork = (handle: Agent.WorkHandle | undefined, target?: Agent.DocumentKey) =>
  handle &&
  (!target || Agent.workKey(handle.key) === Agent.workKey(Agent.bindWork("families", target)))
    ? Effect.succeed(handle)
    : Effect.fail(refused("Reviewed Work for the selected document is required", "work.target"));

const model = (opening: Opening, step: StepRunner) => (key: string, body: unknown) =>
  step.native({ key, body, sessionId: opening.sessionId, target: opening.act });
const docFootprint = (key: Agent.DocumentKey) => ({ kind: "document" as const, key });
const memberFootprint = ({ pod, path }: PodMember) => ({ kind: "member" as const, pod, path });
const dirFootprint = ({ path }: { path: string }) => ({ kind: "directory" as const, path });
const referenceStem = (reference: string) => sha256Hex(reference).slice(0, 24);
const captureName = (reference: string, familyId: number) =>
  familyMemberPath(`${referenceStem(reference)}-${familyId}`);

const nativePlanInput = z
  .object({ plan: z.string(), source: sealedFamilySource })
  .and(nativeRequestSchema("families.apply"));
const planResults = z.object({ results: z.array(Agent.familyPlanResultSchema) });

export function familyCommandsFor<Pods>(deps: FamilyCommandPorts<Pods>) {
  const { cache, captures } = deps;
  const open = Effect.fn("Families.open")(function* (target: Target) {
    const opening = yield* openProductDocument(target);
    if (opening.openDoc.isFamilyDocument) return yield* refused("Select an open project document");
    return opening;
  });
  const bindPlan = Effect.fn("Families.bindPlan")(function* (
    sources: Draft[] | undefined,
    work: Agent.WorkHandle,
    doc: Agent.FamiliesRouteDocument,
    opening: Opening,
    pods: Pods,
  ) {
    const scope = Agent.stagedFilter(doc);
    if (!scope) return yield* refused("Stage a scope before planning");
    const cells = editedEntries(doc.cells);
    const edits = cells.length === 1 ? "grid edit" : "grid edits";
    if (doc.patch.edit && cells.length)
      return yield* refused(
        `The patch ${doc.patch.edit.value.path} and ${cells.length} ${edits} cannot be written together. Ask Pea to remove the patch or to clear the ${edits}.`,
      );
    const process = yield* productIO("families.process", () => deps.process(opening.target));
    return yield* Effect.forEach(yield* sourcesFor(sources, doc), (draft) =>
      Effect.gen(function* () {
        const sealed = yield* deps.compose(draft.source, pods);
        const source = yield* productDecode(sealedFamilySource, sealed.source, "families.source");
        const staged = doc.patch.edit?.value;
        if (staged && Agent.canonicalRouteInput(draft.source) !== Agent.canonicalRouteInput(staged))
          return yield* refused("Plan the exact native patch source staged in Families Work");
        const hasPatch = Agent.isRecord(JSON.parse(sealed.specJson)?.patch);
        if (!hasPatch && (staged || !draft.familyNames))
          return yield* refused(
            staged
              ? `Only a family patch can be staged at patch.edit, a file with a patch object. ${source.root.path} has none.`
              : `${source.root.path} has no patch object, as a family model has none, so name the families it is for: sources: [{ source, familyNames }] in families.apply, or familyNames beside source in families.plan.`,
          );
        const generated =
          draft.familyNames?.length === 1
            ? familyStagedPatch(doc.cells, draft.familyNames[0]!)
            : null;
        const consumed: Plan["sealed"]["consumed"] = staged
          ? { key: work.key, route: "families", cells: [], patch: true }
          : generated && Agent.canonicalRouteInput(generated.spec) === unstamped(source)
            ? { key: work.key, route: "families", cells: generated.keys }
            : null;
        if (consumed) {
          const observed = yield* productIO("families.observation", () =>
            captures.latestFamilies(work.key),
          );
          if (
            !observed ||
            observed.capturedAt !== doc.takenAt ||
            !sameDocumentMark(observed.documentMark, opening.mark)
          )
            return yield* refused(
              "Read these staged families in this exact document before planning",
            );
        }
        return {
          kind: "native",
          process,
          planned: {
            scope,
            excluded: doc.excluded,
            familyNames: draft.familyNames,
            written: cells.map(([cell]) => cell),
          },
          sealed: {
            ...sealed,
            source,
            consumed,
            executionOptions: draft.executionOptions,
            ...(consumed && { takenAt: doc.takenAt }),
          },
        } satisfies Plan;
      }),
    );
  });

  const sourceFacts = (source: z.output<typeof sealedFamilySource>) =>
    [source.root, ...source.dependencies].flatMap((member, index): Agent.Consumed[] =>
      member.id && (index > 0 || source.root.origin === "SavedMember")
        ? [
            {
              kind: "member",
              probe: { pod: member.id, path: member.path },
              expected: member.sha256,
            },
          ]
        : [],
    );
  const rebind = Effect.fn("Families.rebind")(function* (
    source: z.output<typeof sealedFamilySource>,
    pods: Pods,
  ) {
    const facts = sourceFacts(source);
    for (const fact of facts) {
      if (fact.kind !== "member") continue;
      const current = yield* deps.readMember(fact.probe, pods);
      if (current.sha256 !== fact.expected || !sourceHashMatches(current))
        return yield* refused(
          `Family source '${fact.probe.path}' changed after the plan. Run op:families.plan again and use the new receipt.`,
          "preview.stale",
        );
    }
    return facts;
  });

  type PlanRead = <K extends "revit.catalog.loaded-families" | "families.plan">(
    key: K,
    input: z.output<ReturnType<typeof nativeRequestSchema<K>>>,
  ) => Effect.Effect<unknown, Refused>;
  const verifyOpening = (opening: Opening) =>
    verifyDocumentMark(opening, deps.mark).pipe(
      Effect.provideService(RevitRead, deps.revit),
      Effect.provide(FeedDepsNoopLayer),
    );
  const preview = Effect.fn("Families.preview")(function* (
    id: string,
    opening: Opening,
    prepared: Plan,
    read: PlanRead,
  ) {
    yield* verifyOpening(opening);
    const familyNames = yield* productTry("domain.refused", () =>
      familiesToPlan(prepared.sealed.specJson, prepared.planned.familyNames),
    );
    const catalog = yield* productDecode(
      nativeResponseSchema("revit.catalog.loaded-families"),
      yield* read(
        "revit.catalog.loaded-families",
        Agent.familyCatalogRequest(prepared.planned.scope),
      ),
      "families.catalog",
    );
    const problem = Agent.familyCatalogProblem(catalog);
    if (problem) return yield* refused(problem.message);
    const resolved = [...new Set(catalog.families.map((x) => x.familyName))];
    const outside = familyNames?.filter((name) => !resolved.includes(name)) ?? [];
    if (outside.length)
      return yield* refused(`Families ${outside.join(", ")} are outside the reviewed scope`);
    const result = yield* productDecode(
      nativeResponseSchema("families.plan"),
      yield* read("families.plan", {
        specJson: prepared.sealed.specJson,
        executionOptions: prepared.sealed.executionOptions,
        familyNames: familyNames ?? resolved,
      }),
      "families.plan",
    );
    yield* verifyOpening(opening);
    if (result.diagnostics.length)
      return yield* refused(result.diagnostics.map(diagnosticLine).join(" · "));
    const entries = yield* productDecode(
      z.array(Agent.ffPlanEntrySchema),
      result.families,
      "families.plan",
    );
    const loaded = new Set(
      catalog.families.flatMap((f) =>
        f.types.map((t) => JSON.stringify([f.familyName, t.typeName])),
      ),
    );
    return {
      id,
      executionContext: opening.act,
      plan: entries,
      included: familiesIncluded({ entries }, prepared.planned.excluded),
      excluded: familiesExcluded({ entries }, prepared.planned.excluded),
      orphaned: prepared.planned.written.filter((cell) => {
        const { familyName, typeName } = Agent.familyCellAddress(cell);
        return !loaded.has(JSON.stringify([familyName, typeName]));
      }),
    } satisfies Agent.FamilyPlanResult;
  });
  const readPlan =
    (opening: Opening, by: Writer): PlanRead =>
    (key, request) =>
      deps.revit.native(key, { target: opening.target, request, via: null }).pipe(
        Effect.provideService(RequestIdentity, by),
        Effect.provide(FeedDepsNoopLayer),
        Effect.map(({ body }) => body),
      );

  const bindPreview = Effect.fn("Families.bindPreview")(function* (
    input: z.output<(typeof familyCommands)["families.plan"]["input"]>,
    ctx: BindContext,
  ) {
    const opening = yield* open(ctx.target);
    const work = yield* scopedWork(input.work, opening.act.key);
    const doc = yield* readProductWork(familiesWork.schema, work);
    const sources = input.source && [{ ...input, source: input.source }];
    const items = yield* bindPlan(sources, work, doc, opening, yield* deps.pods(opening.target));
    return {
      prepared: {
        ...(input.source ? items[0]! : { kind: "batch" as const, items }),
        id: ctx.admissionId,
        opening,
      },
      claims: [],
      footprint: [],
      target: opening.target,
      consumes: [
        consumedWork(work, doc),
        ...sealedMarkProbe(opening.mark),
        ...items.flatMap((item) => sourceFacts(item.sealed.source)),
        {
          kind: "incarnation" as const,
          probe: { target: opening.target, process: items[0]!.process },
          expected: true as const,
        },
      ],
    };
  });
  const plan = defineCommand(
    { key: "families.plan", input: familyCommands["families.plan"].input },
    {
      bind: bindPreview,
      run: ({ id, opening, ...plan }, step) =>
        Effect.gen(function* () {
          const read: PlanRead = (key, input) =>
            Effect.flatMap(model(opening, step)(key, input), stepResult);
          if (plan.kind !== "batch")
            return { result: { ...(yield* preview(id, opening, plan, read)), sealedPlan: plan } };
          const results = yield* Effect.forEach(plan.items, (item) =>
            preview(id, opening, item, read),
          );
          return {
            result: {
              id,
              executionContext: opening.act,
              sealedPlan: plan,
              results,
              plan: results.flatMap((row) => row.plan),
              included: Object.assign({}, ...results.map((row) => row.included)),
              excluded: results.flatMap((row) => row.excluded),
              orphaned: results.flatMap((row) => row.orphaned),
            },
          };
        }),
    },
  );

  const apply = (key: "families.apply" | "families.apply.preview") =>
    productWorkWrite(
      { key, ...familyCommands[key] },
      familiesWork,
      deps.mark,
      Effect.fn("Families.bindApply")(function* (ctx) {
        const input = yield* productDecode(
          Agent.familyActions["families.apply"].input,
          ctx.authored,
        );
        const { by, doc, work, target } = ctx;
        const pods = yield* deps.pods(target);
        const opening = {
          act: ctx.act,
          mark: ctx.mark,
          openDoc: ctx.openDoc,
          sessionId: ctx.sessionId,
          target,
        };
        if (ctx.openDoc.isFamilyDocument) return yield* refused("Select an open project document");
        let paired: { item: Plan; result: Agent.FamilyPlanResult }[];
        let batch: boolean;
        if (input.plan) {
          const [row] = yield* ctx.readReceipts({ id: input.plan, document: ctx.act.key });
          if (
            row?.key !== "families.plan" ||
            row.state !== "succeeded" ||
            row.target.kind !== "document" ||
            !("fence" in row.target) ||
            !Agent.sameOpenFence(row.target.fence, ctx.act.fence) ||
            row.target.key !== ctx.act.key ||
            !sameDocumentMark(
              row.consumes.find((item) => item.kind === "document-mark")?.probe,
              opening.mark,
            ) ||
            (row.target.session && row.target.session !== ctx.sessionId)
          )
            return yield* refused(
              "input.plan is not a finished Families plan of this open document. Run op:families.plan again and pass the new receipt's id as input.plan.",
              "preview.stale",
            );
          const bound = row.consumes.find((item) => item.kind === "work");
          const reviewed = Agent.workHandleSchema.safeParse(bound?.probe.handle);
          if (
            !reviewed.success ||
            Agent.canonicalRouteInput(reviewed.data) !== Agent.canonicalRouteInput(work)
          )
            return yield* refused(
              "Families Work changed after the plan. Run op:families.plan again and pass the new receipt's id as input.plan.",
              "preview.stale",
            );
          const { sealedPlan: saved } = yield* productDecode(
            z.object({ sealedPlan: plans }),
            row.result,
            "preview.stale",
          );
          const process = yield* productIO("families.process", () => deps.process(target));
          if (saved.kind === "batch") {
            const { results } = yield* productDecode(planResults, row.result, "preview.stale");
            if (results.length !== saved.items.length)
              return yield* refused("Families preview omitted a plan leaf", "preview.stale");
            paired = saved.items.map((item, index) => ({ item, result: results[index]! }));
          } else
            paired = [
              {
                item: saved,
                result: yield* productDecode(
                  Agent.familyPlanResultSchema,
                  row.result,
                  "preview.stale",
                ),
              },
            ];
          if (
            paired.some(
              ({ item }) =>
                Agent.canonicalRouteInput(item.process) !== Agent.canonicalRouteInput(process),
            )
          )
            return yield* refused(
              "Revit restarted after the plan. Run op:families.plan again and pass the new receipt's id as input.plan.",
              "preview.stale",
            );
          batch = saved.kind === "batch";
        } else {
          const asked = input.sources ?? (input.source && [{ source: input.source }]);
          const items = yield* bindPlan(asked, work, doc, opening, pods);
          const read = readPlan(opening, by);
          paired = yield* Effect.forEach(items, (item) =>
            preview(ctx.previewId, opening, item, read).pipe(
              Effect.map((result) => ({ item, result })),
            ),
          );
          batch = !input.source;
        }
        const consumes: Agent.Consumed[] = [];
        const footprint = [docFootprint(ctx.act.key)];
        const sources = new Set<string | null>();
        const leaves = yield* Effect.forEach(paired, ({ item, result }) =>
          Effect.gen(function* () {
            consumes.push(...(yield* rebind(item.sealed.source, pods)));
            sources.add(item.sealed.source.root.id);
            const entries = [result.plan].flat();
            const allowed = new Set(input.include === "all" ? [] : input.include);
            const hashes = Object.fromEntries(
              Object.entries(result.included).filter(
                ([id]) =>
                  input.include === "all" ||
                  allowed.has(id) ||
                  entries.some((e) => String(e.familyId) === id && allowed.has(e.familyName)),
              ),
            );
            const targets = entries.filter((e) => e.changes.length + e.runEffects.length);
            const consumed = item.sealed.consumed;
            const patchNames =
              consumed?.patch &&
              targets.length &&
              entries.every((e) => !e.refusals.length) &&
              targets.every((e) => e.familyId != null && Object.hasOwn(hashes, String(e.familyId)))
                ? targets.map((e) => e.familyName)
                : [];
            const request = yield* productDecode(
              nativePlanInput,
              {
                plan: input.plan ?? `${referenceStem(ctx.previewId)}:prepared`,
                specJson: item.sealed.specJson,
                source: item.sealed.source,
                expectedPlanHashes: hashes,
                executionOptions: item.sealed.executionOptions,
                familyNames: Object.fromEntries(
                  entries.flatMap((e) =>
                    e.familyId != null && Object.hasOwn(hashes, String(e.familyId))
                      ? [[String(e.familyId), e.familyName]]
                      : [],
                  ),
                ),
              },
              "native.input",
            );
            return {
              request,
              included: Object.keys(hashes).length > 0,
              cells: [
                ...(consumed?.cells ?? []).flatMap((cell) =>
                  ctx.bindEdit(["cells", cell], {
                    families: [Agent.familyCellAddress(cell).familyName],
                    converged: false,
                  }),
                ),
                ...(patchNames.length
                  ? ctx.bindEdit(["patch"], { families: patchNames, converged: true })
                  : []),
              ],
            };
          }),
        );
        const leftOut = paired.flatMap(({ result }) =>
          [result.plan].flat().flatMap(({ familyName, refusals }) => {
            const reason = refusals.map(({ message }) => message).join(" ");
            return refusals.length ? [{ familyName, reason }] : [];
          }),
        );
        const selected = leaves.filter((leaf) => leaf.included);
        if (!selected.length) {
          const unasked = paired.flatMap(({ result: { plan, included } }) =>
            [plan].flat().filter((entry) => Object.hasOwn(included, String(entry.familyId))),
          );
          const why = [
            ...leftOut.map(({ familyName, reason }) => `${familyName}: ${reason}`),
            ...unasked.map(({ familyName }) => `${familyName}: not named in include`),
          ];
          return yield* refused(
            `Nothing to write. ${why.join("; ") || "The families already have these values."}`,
          );
        }
        if (doc.takenAt) {
          const reading = yield* productIO("families.observation", () =>
            captures.latestFamilies(work.key),
          );
          if (
            !reading ||
            reading.capturedAt !== doc.takenAt ||
            !sameDocumentMark(reading.documentMark, opening.mark)
          )
            return yield* refused(
              "The Families reading changed after it was reviewed. Run op:families.read again, then plan and apply from the new reading.",
              "preview.stale",
            );
        }
        const directories = yield* Effect.forEach(sources, (pod) =>
          deps.runDirectory(pod, pods).pipe(Effect.map(dirFootprint)),
        );
        return {
          batch,
          leaves: selected,
          leftOut,
          work,
          takenAt: doc.takenAt,
          by,
          request: batch ? selected.map((leaf) => leaf.request) : selected[0]!.request,
          diff: paired.map(({ result }) => result.plan),
          evidence: paired.map(({ item }) => item.sealed.source),
          consumes,
          footprint: [...footprint, ...directories],
          claims: input.plan ? [{ kind: "receipt" as const, id: input.plan }] : [],
        };
      }),
      key === "families.apply.preview"
        ? undefined
        : (p, opening, step) =>
            Effect.gen(function* () {
              const results = [];
              const leftOut = [...p.leftOut];
              const written: string[] = [];
              const failed: string[] = [];
              let source = yield* productIO("families.observation", () =>
                captures.latestFamilies(p.work.key),
              );
              for (const leaf of p.leaves) {
                yield* rebind(leaf.request.source, yield* deps.pods(opening.target));
                const dispatched = yield* step.native({
                  key: "families.apply",
                  body: leaf.request,
                  cells: leaf.cells,
                  sessionId: opening.sessionId,
                  target: opening.act,
                });
                const native = yield* productDecode(
                  nativeResponseSchema("families.apply"),
                  yield* stepResult(dispatched),
                  "families.result",
                );
                const succeeded = new Set(
                  native.receipts.filter((x) => x.success).map((x) => x.familyName),
                );
                const expected = leaf.request.familyNames;
                if (
                  new Set(native.receipts.map((row) => row.familyId)).size !==
                    native.receipts.length ||
                  native.receipts.some((row) => expected[String(row.familyId)] !== row.familyName)
                )
                  failed.push("Revit returned duplicate or unexpected family identities");
                for (const { success, converged, familyName, error, errors } of native.receipts)
                  if (!success || !converged)
                    failed.push(
                      `${familyName} (${error || errors.join(", ") || "no reason given"})`,
                    );
                if (!succeeded.size && !native.diagnostics.some((d) => d.code === "Cancelled")) {
                  const left = leftOut.map((row) => `${row.familyName} (${row.reason})`);
                  const later = p.leaves
                    .slice(results.length + 1)
                    .flatMap(({ request }) => Object.values(request.familyNames));
                  const says = Object.entries({
                    Written: written,
                    "Not started": later,
                    "Failed or left out": [...left, ...failed],
                  }).flatMap(([word, names]) =>
                    names.length ? `${word}: ${names.join(", ")}.` : [],
                  );
                  if (!native.receipts.length) says.push(native.reason ?? "No family was applied");
                  return yield* refused(says.join(" "), "family.apply.empty");
                }
                written.push(...succeeded);
                for (const familyName of Object.values(leaf.request.familyNames))
                  if (!native.receipts.some((row) => row.familyName === familyName))
                    leftOut.push({ familyName, reason: "stopped before it was written" });
                if (succeeded.size) {
                  yield* cache.invalidateScope(
                    Agent.workKey(p.work.key),
                    HEAVY_READ_KINDS.loadedFamilies,
                  );
                }
                let readback: { readback?: { id: string }; readbackError?: string } = {};
                if (succeeded.size)
                  yield* Effect.gen(function* () {
                    if (
                      !source ||
                      source.capturedAt !== p.takenAt ||
                      source.document !== opening.act.key
                    )
                      return yield* refused(
                        "The reviewed Families reading is no longer the latest saved reading",
                      );
                    const names = [...succeeded];
                    const target = opening.target;
                    const { body } = yield* deps.revit
                      .native("revit.matrix.loaded-families", {
                        target,
                        via: null,
                        request: {
                          filter: {
                            categoryNames: source.filter.categoryNames,
                            familyNames: names,
                            placementScope: "AllLoaded",
                          },
                          budget: { maxEntries: names.length, maxSamplesPerEntry: 1000 },
                          includeTempPlacement: false,
                        },
                      })
                      .pipe(
                        Effect.provide(FeedDepsNoopLayer),
                        Effect.provideService(RequestIdentity, p.by),
                      );
                    const id = source.id;
                    const at = new Date(yield* Clock.currentTimeMillis).toISOString();
                    source = yield* productIO("families.readback", () =>
                      captures.saveFamiliesReadback(id, target.key, names, at, body),
                    );
                    readback = { readback: { id: source.id } };
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.sync(() => {
                        readback = {
                          readbackError: `Families applied, but their loaded-project values could not be verified: ${error.message}`,
                        };
                      }),
                    ),
                  );
                results.push({ executionContext: opening.act, native, ...readback });
              }
              const result = p.batch ? { results, leftOut } : { ...results[0]!, leftOut };
              const unverifiable = results.find((row) => row.readbackError);
              if (unverifiable || failed.length || leftOut.length > p.leftOut.length)
                return yield* new Refused({
                  next: { kind: "again" },
                  problem: "step.unknown",
                  status: 409,
                  result,
                  message:
                    unverifiable?.readbackError ??
                    "Not every reviewed family was applied. Inspect the per-family receipts before restaging.",
                });
              return result;
            }),
    );

  const publish = (
    work: Agent.WorkHandle,
    ctx: Pick<BindContext, "by" | "admissionId">,
    patches: Agent.RouteStatePatch[],
  ) =>
    Effect.gen(function* () {
      const result = yield* productIO("work.publish", () =>
        deps.publish(work.key, ctx.by, ctx.admissionId, patches, work.revision),
      );
      if (!result.ok) return yield* refused("Work changed during publication", "work.changed");
      return result;
    });

  const bindObservation = Effect.fn("Settings.bindObservation")(function* (
    input: z.output<(typeof settingsCommands)["settings.observe"]["input"]>,
    ctx: BindContext,
  ) {
    const handle = yield* scopedWork(input.work);
    if (
      Agent.workKey(handle.key) !== Agent.workKey(Agent.bindFile(Agent.podMemberFile(input.member)))
    )
      return yield* refused("Exact member Work and expected revision are required");
    const doc = yield* readProductWork(podsWork.schema, handle);
    const saved = yield* deps.readMember(input.member, yield* deps.pods(ctx.target));
    if (input.sha256 && input.sha256 !== saved.sha256)
      return yield* refused("Saved member changed; read it and adopt the current bytes");
    if (!input.replaceEdits && Object.values(doc.fields).some((cell) => cell.edit))
      return yield* refused(
        "Pending edits retain their original basis; explicitly replace edits to adopt another baseline",
      );
    const basis = {
      file: Agent.podMemberFile(input.member),
      rawContent: saved.content,
      sha256: saved.sha256,
    };
    return {
      prepared: { handle, ctx, basis },
      claims: [],
      footprint: [],
      consumes: [
        consumedWork(handle, doc),
        { kind: "member" as const, probe: input.member, expected: saved.sha256 },
      ],
    };
  });
  const observe = defineCommand(
    { key: "settings.observe", input: settingsCommands["settings.observe"].input },
    {
      bind: bindObservation,
      run: ({ handle, ctx, basis }) =>
        Effect.gen(function* () {
          yield* publish(handle, ctx, [
            { path: ["basis"], value: basis },
            { path: ["fields"], value: {} },
          ]);
          return {
            result: { envelope: yield* productIO("work.read", () => deps.readWork(handle.key)) },
          };
        }),
    },
  );
  const bindMemberSave = Effect.fn("Settings.bindMemberSave")(function* (
    { work, destination }: z.output<(typeof settingsCommands)["settings.write"]["input"]>,
    ctx: BindContext,
  ) {
    const handle = yield* scopedWork(work);
    const key = handle.key;
    if (key.binding !== "file" || !key.file.home.startsWith("pod:") || key.route !== "pods")
      return yield* refused("Reviewed member Work is required");
    const doc = yield* readProductWork(podsWork.schema, handle);
    if (
      doc.basis &&
      Agent.canonicalRouteInput(doc.basis.file) !== Agent.canonicalRouteInput(key.file)
    )
      return yield* refused("The original member basis changed");
    if (!destination && !doc.basis)
      return yield* refused(
        "Open the member's saved bytes before saving; this Work has no saved basis",
      );
    const member = destination ?? { pod: key.file.home.slice(4), path: key.file.path };
    const cleanFields = Agent.withoutSuggestions(doc.fields);
    const retirementCells = destination
      ? []
      : Object.keys(cleanFields).flatMap(
          (field) => editCell(handle, { fields: cleanFields }, ["fields", field]) ?? [],
        );
    if (!destination && !retirementCells.length) return yield* refused("Nothing staged to save.");
    const request = {
      ...member,
      content: Agent.settingsCandidate(doc.basis?.rawContent ?? "{}", cleanFields),
      ...(!destination && doc.basis && { expectedSha256: doc.basis.sha256 }),
    };
    return {
      retirementCells,
      prepared: { ctx, handle, request, destination, retirementCells },
      claims: [],
      footprint: [memberFootprint(member)],
      consumes: [consumedWork(handle, doc)],
    };
  });
  const save = defineCommand(
    { key: "settings.write", input: settingsCommands["settings.write"].input },
    {
      bind: bindMemberSave,
      run: ({ ctx, handle, request, destination, retirementCells }, step) =>
        Effect.gen(function* () {
          const { file, home, content } = yield* deps.writeMember(
            request,
            yield* deps.pods(ctx.target),
            ctx.by,
          );
          if (destination) return { result: { file } };
          yield* step.retire(retirementCells, {
            kind: "home-write",
            seq: home.seq,
            sha256: home.sha256,
          });
          const live = yield* productIO("settings.publication", () => deps.readWork(handle.key));
          if (!live) return yield* refused("Member saved; its Work is no longer open");
          const publication = yield* publish({ ...handle, revision: live.revision }, ctx, [
            {
              path: ["basis"],
              value: { file: Agent.podMemberFile(file), rawContent: content, sha256: file.sha256 },
            },
          ]);
          return { result: { file, publication } };
        }),
    },
  );
  const bindCapture = Effect.fn("Families.bindCapture")(function* (
    { work }: z.output<(typeof familyCommands)["families.capture"]["input"]>,
    ctx: BindContext,
  ) {
    const opening = yield* open(ctx.target);
    const handle = yield* scopedWork(work, opening.act.key);
    const doc = yield* readProductWork(familiesWork.schema, handle);
    const input = yield* productDecode(
      Agent.familyActions["families.capture"].input,
      yield* Effect.try({
        try: () => familyCommands["families.capture"].derive(Agent.withoutSuggestions(doc)),
        catch: (error) => refused(error instanceof Error ? error.message : String(error)),
      }),
    );
    const reference = ctx.admissionId;
    const pods = yield* deps.pods(opening.target);
    const directory = yield* deps.runDirectory(input.pod, pods);
    return {
      prepared: { input, reference, opening, by: ctx.by },
      claims: [],
      target: opening.target,
      footprint: [
        ...input.familyIds.map((id) =>
          memberFootprint({ pod: input.pod, path: captureName(reference, id) }),
        ),
        dirFootprint(directory),
      ],
      consumes: [consumedWork(handle, doc)],
    };
  });
  const capture = defineCommand(
    { key: "families.capture", input: familyCommands["families.capture"].input },
    {
      bind: bindCapture,
      run: ({ input, opening, reference, by }, step) =>
        Effect.gen(function* () {
          const { pod, familyIds } = input;
          const captured = yield* productDecode(
            nativeResponseSchema("families.capture"),
            yield* stepResult(yield* model(opening, step)("families.capture", { familyIds })),
            "families.capture",
          );
          const requested = new Set(familyIds);
          const pods = yield* deps.pods(opening.target);
          const at = new Date(yield* Clock.currentTimeMillis).toISOString();
          const members: PodMemberWritten[] = [];
          const runs = new Map<number, string>();
          for (const family of captured.families) {
            if (!family.success || !family.modelJson || !requested.has(family.familyId)) continue;
            const { unmodeled = [], ...spec } = z
              .looseObject({ unmodeled: z.array(z.unknown()).optional() })
              .parse(JSON.parse(family.modelJson));
            const content = `${JSON.stringify({ $schema: "/schemas/settings/FamilyFoundry/models.json", ...spec }, null, 2)}\n`;
            const { file } = yield* deps.writeMember(
              { pod, path: captureName(reference, family.familyId), content },
              pods,
              by,
            );
            members.push(file);
            runs.set(
              family.familyId,
              yield* deps.writeCaptureRun(pods, at, file, "families.capture", {
                "unmodeled.json": `${JSON.stringify(unmodeled, null, 2)}\n`,
              }),
            );
          }
          return {
            result: {
              executionContext: opening.act,
              members,
              evidence: familiesCaptureEvidenceSchema.parse({
                diagnostics: captured.diagnostics,
                families: captured.families.map(({ modelJson: _, ...family }) => ({
                  ...family,
                  run: runs.get(family.familyId) ?? null,
                })),
              }),
            },
          };
        }),
    },
  );
  const bindDraftSave = Effect.fn("Families.bindDraftSave")(function* (
    { work, pod }: z.output<(typeof familyCommands)["families.save-draft"]["input"]>,
    ctx: BindContext,
  ) {
    const handle = yield* scopedWork(work);
    const doc = yield* readProductWork(familiesWork.schema, handle);
    const drafts = yield* sourcesFor(undefined, Agent.withoutSuggestions(doc));
    const members = drafts.flatMap(({ source }) =>
      "content" in source ? [{ pod, path: source.path, content: source.content }] : [],
    );
    if (!members.length) return yield* refused("The staged patch is already a saved Pod file");
    return {
      prepared: { members, by: ctx.by, target: ctx.target },
      footprint: members.map(memberFootprint),
      consumes: [consumedWork(handle, doc)],
      claims: [],
    };
  });
  const saveDraft = defineCommand(
    { key: "families.save-draft", input: familyCommands["families.save-draft"].input },
    {
      bind: bindDraftSave,
      run: ({ members, by, target }) =>
        Effect.gen(function* () {
          const pods = yield* deps.pods(target);
          const files = yield* Effect.forEach(members, (member) =>
            deps.writeMember(member, pods, by).pipe(Effect.map(({ file }) => file)),
          );
          return { result: { saved: files.length, members: files } };
        }),
    },
  );

  const bindReading = Effect.fn("Families.bindReading")(function* (
    { work, readId }: z.output<(typeof familyCommands)["families.read"]["input"]>,
    ctx: BindContext,
  ) {
    if (!deps.families) return yield* refused("Families reader is unavailable");
    const opening = yield* open(ctx.target);
    const handle = yield* scopedWork(work, opening.act.key);
    const doc = yield* readProductWork(familiesWork.schema, handle);
    const filter = Agent.stagedFilter(doc);
    if (!filter?.categoryNames.length)
      return yield* refused("Choose a family category before reading");
    return {
      prepared: { handle, readId, filter, opening, ctx },
      claims: [],
      footprint: [],
      target: opening.target,
      consumes: [consumedWork(handle, doc, [["scope"]])],
    };
  });
  const read = defineCommand(
    { key: "families.read", input: familyCommands["families.read"].input },
    {
      bind: bindReading,
      run: ({ handle, readId, filter, opening, ctx }) =>
        Effect.gen(function* () {
          const saved = yield* productIO("families.read", () =>
            deps.families!.read({
              fleet: deps.fleet,
              cache,
              readId,
              work: handle.key,
              document: opening.act.key,
              selection: opening.target,
              documentTitle: opening.openDoc.title,
              filter,
            }),
          );
          if (saved.progress && saved.progress.state !== "complete")
            return yield* refused(
              saved.progress.message ?? `Families read ${saved.progress.state}`,
            );
          const live = yield* productIO("work.read", () => deps.readWork(handle.key));
          if (
            !live ||
            Agent.canonicalRouteInput(Agent.stagedFilter(familiesWork.schema.parse(live.doc))) !==
              Agent.canonicalRouteInput(filter)
          )
            return yield* refused(
              "Families Work changed during the read; read the current scope again",
            );
          const published = yield* publish({ ...handle, revision: live.revision }, ctx, [
            { path: ["takenAt"], value: saved.capturedAt },
          ]);
          return {
            result: summarizeFamiliesObservation(
              Agent.familiesObservationSchema.parse({
                ...saved,
                envelope: { revision: published.revision },
              }),
            ),
          };
        }),
    },
  );
  const bindCancelRead = Effect.fn("Families.bindCancelRead")(function* (
    { readId }: z.output<(typeof familyCommands)["families.cancel-read"]["input"]>,
    ctx: BindContext,
  ) {
    if (!deps.families) return yield* refused("Families reader is unavailable");
    const opening = yield* open(ctx.target);
    return {
      prepared: { readId, document: opening.act.key },
      claims: [],
      footprint: [],
      consumes: [],
      target: opening.target,
    };
  });
  const cancel = defineCommand(
    { key: "families.cancel-read", input: familyCommands["families.cancel-read"].input },
    {
      bind: bindCancelRead,
      run: ({ readId, document }) =>
        productIO("families.cancel-read", () => deps.families!.cancel(readId, document)).pipe(
          Effect.as({ result: { cancelled: true } }),
        ),
    },
  );
  const commands = {
    "settings.observe": observe,
    "settings.write": save,
    "families.read": read,
    "families.cancel-read": cancel,
    "families.capture": capture,
    "families.plan": plan,
    "families.apply": apply("families.apply"),
    "families.apply.preview": apply("families.apply.preview"),
    "families.save-draft": saveDraft,
  } satisfies Record<
    FamilyActionKey | "families.apply.preview",
    import("@pe/host-core").Command<any, any>
  >;
  return commands;
}

export const readFamily = Effect.fn("Family.read")(function* (
  raw: {
    key: string;
    input?: unknown;
    target?: Agent.DocumentActTarget & { session?: string };
    scope: unknown;
  },
  deps: {
    captures: {
      family(id: string): Promise<Agent.FamilyCapture>;
      saveFamily(
        value: Omit<Agent.FamilyCapture, "id">,
        current: () => Promise<void>,
      ): Promise<Agent.FamilyCapture>;
    };
    readWork: (key: Agent.WorkKey) => Promise<{ doc: unknown; revision: number } | null>;
    projectReader: (target: Agent.DocumentActTarget) => Effect.Effect<ProjectReader, unknown>;
  },
) {
  const { captures } = deps;
  if (raw.key === "family.saved") {
    const { id } = yield* productDecode(Agent.familyReads[raw.key].input, raw.input ?? {});
    return yield* productIO("family.saved", () => captures.family(id));
  }
  if (raw.key !== "parameter-links.read") return yield* refused("Unknown Family reading");
  const { evaluate } = yield* productDecode(Agent.familyReads[raw.key].input, raw.input ?? {});
  const scope = yield* productDecode(Agent.workKeySchema, raw.scope);
  if (!raw.target) return yield* refused("A document key is required for a live Family reading");
  const reader = yield* deps.projectReader(raw.target);
  const view = yield* productIO("family.work", () => deps.readWork(scope));
  if (!view) return yield* refused("Author this route's Work before reading it");
  const document = yield* productDecode(parameterLinksRouteState.schema, view.doc);
  const stored = yield* reader.read("revit.detail.parameter-links", { includeEvaluation: false });
  const { profile: liveProfile } = yield* productDecode(parameterLinksDataSchema, stored);
  const profile = evaluate
    ? yield* productTry(
        "family.read",
        () => Agent.mergeParameterProfile(document, liveProfile ?? null).request.profile,
      )
    : null;
  const data = profile
    ? yield* reader.read("revit.apply.parameter-links.preview", { profile, reconcile: false })
    : stored;
  const reading = {
    kind: "parameter-links" as const,
    value: yield* productDecode(Agent.parameterLinksReadingSchema, {
      ...(data as object),
      basis: Agent.canonicalRouteInput(profile ?? liveProfile ?? null),
      workRevision: view.revision,
      evaluated: evaluate,
      stored: liveProfile,
      evaluation: evaluate ? (data as { evaluation?: unknown }).evaluation : null,
    }),
  };
  yield* productIO("family.opening", () => reader.fence());
  const provenance: Agent.FamilyCapture["provenance"] = {
    kind: "live",
    target: reader.lifetime,
    process: reader.process,
  };
  return yield* productIO("family.capture", () =>
    captures.saveFamily(
      { key: scope, capturedAt: reader.capturedAt, provenance, reading },
      reader.fence,
    ),
  );
});
