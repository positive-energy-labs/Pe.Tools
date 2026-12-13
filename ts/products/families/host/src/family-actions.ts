import { Clock, Effect } from "effect";
import {
  RevitFleet,
  RevitRead,
  RequestIdentity,
  defineCommand,
  defineWorkWrite,
  sha256Hex,
  type BindContext,
  type ConfirmationToken,
  type HeavyReadCache,
  type HomeWrite,
  type Refused,
  type StepRunner,
  type Writer,
} from "@pe/host-core";
import { HEAVY_READ_KINDS } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import {
  authorSchema,
  sameCaller,
  sameOpenFence,
  familyActions,
  familyMemberPath,
  familyReads,
  familiesCaptureEvidenceSchema,
  familiesExcluded,
  familiesIncluded,
  familyCellAddress,
  familyStagedPatch,
  editedEntries,
  parameterLinksRouteState,
  mergeParameterProfile,
  CatalogWorkRefused,
  parameterLinksDataSchema,
  type ParameterLinkProfile,
  parameterLinksReadingSchema,
  settingsCandidate,
  podMemberFile,
  bindFile,
  nativeProcessSchema,
  canonicalRouteInput,
  workKeySchema,
  workHandleSchema,
  workKey,
  bindWork,
  familiesObservationSchema,
  summarizeFamiliesObservation,
  type FamilyActionKey,
  type FamilyReadKey,
  type DocumentActTarget,
  type DocumentKey,
  type PodDraftSource,
  type PodMemberSource,
  type FamilyCapture,
  type FamilyPlanResult,
  type FamiliesObservation,
  type RouteStatePatch,
  appliedScopeSchema,
  familyExecutionOptionsSchema,
  familyCatalogProblem,
  familyCatalogRequest,
  stagedFilter,
  type Consumed,
  type NativeProcess,
  type WorkHandle,
  type WorkKey,
  type FamiliesRouteDocument,
  familyPlanResultSchema,
  ffPlanEntrySchema,
} from "@pe/host-contracts/agent";
import { builtinTools } from "@pe/host-contracts/agent/semantic-actions";
import type {
  PodMember,
  PodMemberComposeResponse,
  PodMemberRead,
  PodMemberSaveRequest,
  PodMemberWriteRequest,
  PodMemberWritten,
} from "@pe/host-contracts/operation-types";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import {
  confirmable,
  consumedWork,
  openProductDocument,
  productDecode,
  productIO,
  productRefusal as refused,
  productWorkWrite,
  readProductWork,
  stepResult,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";
import { z } from "zod";
import type { FamiliesReader } from "./families-reader.ts";

type Source = PodMemberSource | PodDraftSource;
type Draft = {
  source: Source;
  familyNames?: string[];
  executionOptions?: z.infer<typeof familyExecutionOptionsSchema>;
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
  lifetime: DocumentActTarget;
  process: NativeProcess;
};
type Target = BindContext["target"];
type Opening = Effect.Success<ReturnType<typeof openProductDocument>>;

interface FamilyCommandPorts<Pods> {
  readonly fleet: RevitFleet["Service"];
  readonly revit: RevitRead["Service"];
  readonly cache: HeavyReadCache["Service"];
  readonly families?: Pick<FamiliesReader["Service"], "read" | "cancel">;
  readonly captures: {
    latestFamilies(work: WorkKey): Promise<FamiliesObservation | null>;
    saveFamiliesReadback(
      sourceId: string,
      document: DocumentKey,
      names: readonly string[],
      at: string,
      result: unknown,
    ): Promise<FamiliesObservation>;
  };
  readonly mark: ProductDocumentMark | undefined;
  readonly process: (target: Opening["target"]) => Promise<NativeProcess>;
  readonly pods: (target: Target) => Effect.Effect<Pods, Refused>;
  readonly compose: (source: Source, pods: Pods) => Effect.Effect<Sealed, Refused>;
  readonly runDirectory: (pod: string | null, pods: Pods) => Promise<{ path: string }>;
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
  readonly view: (work: WorkKey) => Promise<{ doc: unknown; revision: number } | null>;
  readonly publish: (
    work: WorkKey,
    by: Writer,
    receipt: string,
    patches: RouteStatePatch[],
    revision: number,
  ) => Promise<{ ok: true; revision: number } | { ok: false }>;
  readonly readWork: (work: WorkKey) => Promise<unknown>;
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
const sourceHashMatches = ({ bytesBase64, sha256 }: { bytesBase64: string; sha256: string }) => {
  try {
    return (
      sha256Hex(Uint8Array.fromBase64(bytesBase64, { lastChunkHandling: "strict" })) === sha256
    );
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
    .decode(Uint8Array.fromBase64(source.root.bytesBase64, { lastChunkHandling: "strict" }))
    .replace(/^\uFEFF/, "");
const unstamped = (source: Sealed["source"]) => {
  const { $schema: _, ...rest } = JSON.parse(rootText(source));
  return canonicalRouteInput(rest);
};

const planLeaf = z.object({
  kind: z.literal("native"),
  process: nativeProcessSchema,
  planned: z.object({
    scope: appliedScopeSchema,
    excluded: z.record(z.string(), z.strictObject({ by: authorSchema })),
    familyNames: z.array(z.string()).optional(),
    written: z.array(z.string()),
  }),
  sealed: z.object({
    specJson: z.string(),
    source: sealedFamilySource,
    consumed: z
      .object({
        key: workKeySchema,
        route: z.literal("families"),
        cells: z.array(z.string()),
        patch: z.literal(true).optional(),
      })
      .nullable(),
    takenAt: z.string().nullable().optional(),
    executionOptions: familyExecutionOptionsSchema.optional(),
  }),
});
const plans = z.union([planLeaf, z.object({ kind: z.literal("batch"), items: z.array(planLeaf) })]);
type Plan = z.infer<typeof planLeaf>;
type SourceInput = Pick<
  z.output<(typeof familyActions)["families.apply"]["input"]>,
  "source" | "sources" | "familyNames" | "executionOptions"
>;

const draftSources = (doc: FamiliesRouteDocument): Draft[] => {
  const names = [
    ...new Set(editedEntries(doc.cells).map(([cell]) => familyCellAddress(cell).familyName)),
  ].sort();
  if (doc.patch.edit && names.length)
    throw refused("Stage either a native Family Foundry patch or per-type cells, not both");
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
const sourcesFor = (input: SourceInput, doc: FamiliesRouteDocument) =>
  Effect.try({
    try: () =>
      input.sources ??
      (input.source
        ? [
            {
              source: input.source,
              familyNames: input.familyNames,
              executionOptions: input.executionOptions,
            },
          ]
        : draftSources(doc)),
    catch: (error) => (error instanceof Error ? refused(error.message) : refused(String(error))),
  });
const scopedWork = (handle: WorkHandle | undefined, target?: DocumentKey) =>
  handle && (!target || workKey(handle.key) === workKey(bindWork("families", target)))
    ? Effect.succeed(handle)
    : Effect.fail(refused("Reviewed Work for the selected document is required", "work.target"));

const model = (opening: Opening, step: StepRunner) => (key: string, body: unknown) =>
  step.native({ key, body, sessionId: opening.sessionId, target: opening.act });
const docFootprint = (key: DocumentKey) => ({ kind: "document" as const, key });
const memberFootprint = ({ pod, path }: PodMember) => ({ kind: "member" as const, pod, path });
const dirFootprint = ({ path }: { path: string }) => ({ kind: "directory" as const, path });
const referenceStem = (reference: string) => sha256Hex(reference).slice(0, 24);
const captureName = (reference: string, familyId: number) =>
  familyMemberPath(`${referenceStem(reference)}-${familyId}`);

const nativePlanInput = z
  .object({ plan: z.string(), source: sealedFamilySource })
  .and(nativeRequestSchema("families.apply"));
const planResults = z.object({ results: z.array(familyPlanResultSchema) });

export function familyCommandsFor<Pods>(deps: FamilyCommandPorts<Pods>) {
  const { cache, captures } = deps;
  const open = Effect.fn("Families.open")(function* (target: Target) {
    const opening = yield* openProductDocument(target);
    if (opening.openDoc.isFamilyDocument) return yield* refused("Select an open project document");
    return opening;
  });
  const bindPlan = Effect.fn("Families.bindPlan")(function* (
    input: SourceInput,
    work: WorkHandle,
    doc: FamiliesRouteDocument,
    opening: Opening,
    pods: Pods,
  ) {
    const scope = stagedFilter(doc);
    if (!scope) return yield* refused("Stage a scope before planning");
    const cells = editedEntries(doc.cells);
    if (doc.patch.edit && cells.length)
      return yield* refused(
        "Stage either a native Family Foundry patch or per-type cells, not both",
      );
    const process = yield* productIO("families.process", () => deps.process(opening.target));
    return yield* Effect.forEach(yield* sourcesFor(input, doc), (draft) =>
      Effect.gen(function* () {
        const sealed = yield* deps.compose(draft.source, pods);
        const source = yield* productDecode(sealedFamilySource, sealed.source, "families.source");
        if (
          doc.patch.edit &&
          canonicalRouteInput(draft.source) !== canonicalRouteInput(doc.patch.edit.value)
        )
          return yield* refused("Plan the exact native patch source staged in Families Work");
        const generated =
          draft.familyNames?.length === 1
            ? familyStagedPatch(doc.cells, draft.familyNames[0]!)
            : null;
        const consumed: Plan["sealed"]["consumed"] = doc.patch.edit
          ? { key: work.key, route: "families", cells: [], patch: true }
          : generated && canonicalRouteInput(generated.spec) === unstamped(source)
            ? { key: work.key, route: "families", cells: generated.keys }
            : null;
        if (consumed) {
          const observed = yield* productIO("families.observation", () =>
            captures.latestFamilies(work.key),
          );
          if (
            !observed ||
            observed.capturedAt !== doc.takenAt ||
            observed.document !== opening.act.key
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

  // Preserve the actual inclusion order and digest of every member in the receipt.
  const sourceFacts = (source: z.output<typeof sealedFamilySource>) =>
    [source.root, ...source.dependencies].flatMap((member, index): Consumed[] =>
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
          `Family source '${fact.probe.path}' changed; plan again.`,
          "preview.stale",
        );
    }
    return facts;
  });

  type PlanRead = <K extends "revit.catalog.loaded-families" | "families.plan">(
    key: K,
    input: z.output<ReturnType<typeof nativeRequestSchema<K>>>,
  ) => Effect.Effect<unknown, Refused>;
  const preview = Effect.fn("Families.preview")(function* (
    id: string,
    opening: Opening,
    prepared: Plan,
    read: PlanRead,
  ) {
    const catalog = yield* productDecode(
      nativeResponseSchema("revit.catalog.loaded-families"),
      yield* read("revit.catalog.loaded-families", familyCatalogRequest(prepared.planned.scope)),
      "families.catalog",
    );
    const problem = familyCatalogProblem(catalog);
    if (problem) return yield* refused(problem.message);
    const resolved = [...new Set(catalog.families.map((x) => x.familyName))];
    const outside = prepared.planned.familyNames?.filter((name) => !resolved.includes(name)) ?? [];
    if (outside.length)
      return yield* refused(`Families ${outside.join(", ")} are outside the reviewed scope`);
    const result = yield* productDecode(
      nativeResponseSchema("families.plan"),
      yield* read("families.plan", {
        specJson: prepared.sealed.specJson,
        executionOptions: prepared.sealed.executionOptions,
        familyNames: prepared.planned.familyNames ?? resolved,
      }),
      "families.plan",
    );
    if (result.diagnostics.length)
      return yield* refused(result.diagnostics.map(diagnosticLine).join(" · "));
    const entries = yield* productDecode(
      z.array(ffPlanEntrySchema),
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
        const { familyName, typeName } = familyCellAddress(cell);
        return !loaded.has(JSON.stringify([familyName, typeName]));
      }),
    } satisfies FamilyPlanResult;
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
    const items = yield* bindPlan(input, work, doc, opening, yield* deps.pods(opening.target));
    return {
      prepared: {
        ...(input.source ? items[0]! : { kind: "batch" as const, items }),
        id: ctx.admissionId,
        opening,
        work,
      },
      claims: [],
      footprint: [],
      target: opening.target,
      consumes: [
        consumedWork(work, doc),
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
          if (plan.kind !== "batch") return { result: yield* preview(id, opening, plan, read) };
          const results = yield* Effect.forEach(plan.items, (item) =>
            preview(id, opening, item, read),
          );
          return {
            result: {
              id,
              executionContext: opening.act,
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
        const input = yield* productDecode(familyActions["families.apply"].input, ctx.authored);
        const { by, doc, work, target } = ctx;
        const pods = yield* deps.pods(target);
        const opening = { act: ctx.act, openDoc: ctx.openDoc, sessionId: ctx.sessionId, target };
        if (ctx.openDoc.isFamilyDocument) return yield* refused("Select an open project document");
        let paired: { item: Plan; result: FamilyPlanResult }[];
        let batch: boolean;
        if (input.plan) {
          const [row] = yield* ctx.readReceipts({ id: input.plan, document: ctx.act.key });
          if (
            row?.key !== "families.plan" ||
            row.state !== "succeeded" ||
            row.prepared.state !== "ready" ||
            row.target.kind !== "document" ||
            !("fence" in row.target) ||
            !sameOpenFence(row.target.fence, ctx.act.fence) ||
            row.target.key !== ctx.act.key ||
            (row.target.session && row.target.session !== ctx.sessionId)
          )
            return yield* refused(
              "Apply must name a succeeded Families plan for this exact opening",
              "preview.stale",
            );
          if (!sameCaller(row.caller, by.caller))
            return yield* refused("Plan belongs to another caller", "preview.caller");
          const bound = row.consumes.find((item) => item.kind === "work");
          const reviewed = workHandleSchema.safeParse(bound?.probe.handle);
          if (!reviewed.success || canonicalRouteInput(reviewed.data) !== canonicalRouteInput(work))
            return yield* refused(
              "Families Work changed since the plan; plan again",
              "preview.stale",
            );
          const saved = yield* productDecode(plans, row.prepared.value, "preview.stale");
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
                result: yield* productDecode(familyPlanResultSchema, row.result, "preview.stale"),
              },
            ];
          if (
            paired.some(
              ({ item }) => canonicalRouteInput(item.process) !== canonicalRouteInput(process),
            )
          )
            return yield* refused(
              "The Families preview came from a different Revit process",
              "preview.stale",
            );
          batch = saved.kind === "batch";
        } else {
          const items = yield* bindPlan(input, work, doc, opening, pods);
          const read = readPlan(opening, by);
          paired = yield* Effect.forEach(items, (item) =>
            preview(ctx.previewId, opening, item, read).pipe(
              Effect.map((result) => ({ item, result })),
            ),
          );
          batch = !input.source;
        }
        const consumes: Consumed[] = [];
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
              cells: (consumed?.cells ?? []).map((cell) => ({
                family: familyCellAddress(cell).familyName,
                token: ctx.mint(["cells", cell]),
              })),
              patchNames,
              patch: patchNames.length ? ctx.mint(["patch"]) : undefined,
            };
          }),
        );
        const selected = leaves.filter((leaf) => leaf.included);
        if (!selected.length) return yield* refused("No included family has changes to apply");
        if (doc.takenAt && deps.mark) {
          const mark = yield* productIO("document.mark", () => deps.mark!(ctx.act));
          const captured = Date.parse(doc.takenAt);
          if (
            !Number.isFinite(captured) ||
            (mark.changedAt ?? 0) > captured ||
            (mark.observedSince ?? 0) > captured
          )
            return yield* refused(
              "The reviewed Families reading changed; read and plan again",
              "preview.stale",
            );
        }
        const directories = yield* Effect.forEach(sources, (pod) =>
          productIO("families.output", () => deps.runDirectory(pod, pods)).pipe(
            Effect.map(dirFootprint),
          ),
        );
        return {
          batch,
          leaves: selected,
          work,
          takenAt: doc.takenAt,
          by,
          request: batch ? selected.map((leaf) => leaf.request) : selected[0]!.request,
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
              let source = yield* productIO("families.observation", () =>
                captures.latestFamilies(p.work.key),
              );
              for (const leaf of p.leaves) {
                // A newly changed member must not reach a later leaf of the batch.
                yield* rebind(leaf.request.source, yield* deps.pods(opening.target));
                const dispatched = yield* model(opening, step)("families.apply", leaf.request);
                const native = yield* productDecode(
                  nativeResponseSchema("families.apply"),
                  yield* stepResult(dispatched),
                  "families.result",
                );
                const succeeded = new Set(
                  native.receipts.filter((x) => x.success).map((x) => x.familyName),
                );
                const converged = new Set(
                  native.receipts.filter((x) => x.success && x.converged).map((x) => x.familyName),
                );
                if (!succeeded.size && !native.diagnostics.some((d) => d.code === "Cancelled"))
                  return yield* refused(
                    native.reason ?? "No family was applied",
                    "family.apply.empty",
                  );
                const evidence = { kind: "op-attempt" as const, stepId: dispatched.stepId };
                if (succeeded.size) {
                  // Scope matches the canonical loaded-families store. By-id captures remain available for history.
                  yield* cache.invalidateScope(
                    workKey(p.work.key),
                    HEAVY_READ_KINDS.loadedFamilies,
                  );
                  yield* step.confirm([
                    ...leaf.cells.flatMap(({ family, token }) =>
                      token && succeeded.has(family) ? [{ token, evidence }] : [],
                    ),
                    ...(leaf.patch && leaf.patchNames.every((name) => converged.has(name))
                      ? [{ token: leaf.patch, evidence }]
                      : []),
                  ]);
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
              return p.batch ? { results } : results[0];
            }),
    );

  const publish = (
    work: WorkHandle,
    ctx: Pick<BindContext, "by" | "admissionId">,
    patches: RouteStatePatch[],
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
    if (workKey(handle.key) !== workKey(bindFile(podMemberFile(input.member))))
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
      file: podMemberFile(input.member),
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
    ctx: BindContext & { mintConfirmation: (cell: ConfirmationToken) => ConfirmationToken },
  ) {
    const handle = yield* scopedWork(work);
    const key = handle.key;
    if (key.binding !== "file" || !key.file.home.startsWith("pod:") || key.route !== "pods")
      return yield* refused("Reviewed member Work is required");
    const doc = yield* readProductWork(podsWork.schema, handle);
    if (doc.basis && canonicalRouteInput(doc.basis.file) !== canonicalRouteInput(key.file))
      return yield* refused("The original member basis changed");
    if (!destination && !doc.basis)
      return yield* refused(
        "Open the member's saved bytes before saving; this Work has no saved basis",
      );
    const member = destination ?? { pod: key.file.home.slice(4), path: key.file.path };
    const request = {
      ...member,
      content: settingsCandidate(doc.basis?.rawContent ?? "{}", doc.fields),
      ...(!destination && doc.basis && { expectedSha256: doc.basis.sha256 }),
    };
    const tokens = destination
      ? []
      : Object.keys(doc.fields).flatMap((field) => {
          const token = confirmable(ctx.mintConfirmation, handle, doc, ["fields", field]);
          return token ? [token] : [];
        });
    return {
      prepared: { ctx, handle, request, destination, tokens },
      claims: [],
      footprint: [memberFootprint(member)],
      consumes: [consumedWork(handle, doc)],
    };
  });
  const save = defineWorkWrite(
    { key: "settings.write", input: settingsCommands["settings.write"].input },
    {
      bind: bindMemberSave,
      run: ({ ctx, handle, request, destination, tokens }, step) =>
        Effect.gen(function* () {
          const { file, home, content } = yield* deps.writeMember(
            request,
            yield* deps.pods(ctx.target),
            ctx.by,
          );
          if (destination) return { result: { file } };
          yield* step.confirm(
            tokens.map((token) => ({
              token,
              evidence: { kind: "home-write", seq: home.seq, sha256: home.sha256 },
            })),
          );
          const live = yield* productIO("settings.publication", () => deps.view(handle.key));
          if (!live) return yield* refused("Member saved; its Work is no longer open");
          const publication = yield* publish({ ...handle, revision: live.revision }, ctx, [
            {
              path: ["basis"],
              value: { file: podMemberFile(file), rawContent: content, sha256: file.sha256 },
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
      familyActions["families.capture"].input,
      yield* Effect.try({
        try: () => familyCommands["families.capture"].workIntent.derive(doc),
        catch: (error) => refused(error instanceof Error ? error.message : String(error)),
      }),
    );
    const reference = ctx.previewRef ?? ctx.admissionId;
    const pods = yield* deps.pods(opening.target);
    const directory = yield* productIO("families.output", () => deps.runDirectory(input.pod, pods));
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
    const drafts = yield* sourcesFor({}, doc);
    const members = drafts.map(({ source }) => ({
      pod,
      path: source.path,
      content: "content" in source ? source.content : "",
    }));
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
    const filter = stagedFilter(doc);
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
          const live = yield* productIO("work.read", () => deps.view(handle.key));
          if (
            !live ||
            canonicalRouteInput(stagedFilter(familiesWork.schema.parse(live.doc))) !==
              canonicalRouteInput(filter)
          )
            return yield* refused(
              "Families Work changed during the read; read the current scope again",
            );
          const published = yield* publish({ ...handle, revision: live.revision }, ctx, [
            { path: ["takenAt"], value: saved.capturedAt },
          ]);
          return {
            result: summarizeFamiliesObservation(
              familiesObservationSchema.parse({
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
    target?: DocumentActTarget & { session?: string };
    scope: unknown;
  },
  deps: {
    captures: {
      family(id: string): Promise<FamilyCapture>;
      saveFamily(
        value: Omit<FamilyCapture, "id">,
        current: () => Promise<void>,
      ): Promise<FamilyCapture>;
    };
    readWork: (key: WorkKey) => Promise<{ doc: unknown; revision: number } | null>;
    projectReader: (target: DocumentActTarget) => Effect.Effect<ProjectReader, unknown>;
  },
) {
  if (!Object.hasOwn(familyReads, raw.key)) return yield* refused("Unknown Family reading");
  const key = raw.key as FamilyReadKey;
  const input = familyReads[key].input.parse(raw.input ?? {});
  const { captures } = deps;
  if (key === "family.saved")
    return yield* productIO("family.saved", () =>
      captures.family(familyReads[key].input.parse(input).id),
    );

  const scope = workKeySchema.parse(raw.scope);
  if (!raw.target) return yield* refused("A document key is required for a live Family reading");
  const reader = yield* deps.projectReader(raw.target);
  // Legacy inspection is outside graph/command replay; the typed reading owns tracked Work input.
  const view = yield* productIO("family.work", () => deps.readWork(scope));
  if (!view) return yield* refused("Author this route's Work before reading it");
  const document = parameterLinksRouteState.schema.parse(view.doc);
  const { evaluate } = familyReads["parameter-links.read"].input.parse(input);
  const stored = yield* reader.read("revit.detail.parameter-links", { includeEvaluation: false });
  // Evaluate the profile apply would send: staged ids laid over the stored profile, never staged ids alone.
  const profile = evaluate
    ? (() => {
        try {
          return mergeParameterProfile(document, storedProfile(stored)).request.profile;
        } catch (error) {
          throw error instanceof CatalogWorkRefused ? refused(error.message) : error;
        }
      })()
    : null;
  const data = profile
    ? yield* reader.read("revit.apply.parameter-links.preview", { profile, reconcile: false })
    : stored;
  const reading: FamilyCapture["reading"] = {
    kind: "parameter-links",
    value: parameterLinksReadingSchema.parse({
      ...(data as object),
      basis: canonicalRouteInput(profile ?? storedProfile(stored)),
      workRevision: view.revision,
      evaluated: evaluate,
      // What Revit holds arrives as `profile` on the detail read; `stored` names it for what it is.
      stored: storedProfile(stored),
      // A stored-profile read observes Revit, never the staged profile: it carries no
      // evaluation, so it can never arm an apply of a profile it did not evaluate.
      evaluation: evaluate ? (data as { evaluation?: unknown }).evaluation : null,
    }),
  };
  yield* productIO("family.opening", () => reader.fence());
  const provenance: FamilyCapture["provenance"] = {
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

const storedProfile = (detail: unknown): ParameterLinkProfile | null =>
  parameterLinksDataSchema.shape.profile.parse((detail as { profile?: unknown }).profile) ?? null;
