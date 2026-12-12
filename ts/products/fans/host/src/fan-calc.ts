import * as acquisition from "@pe/fans-contract/fans-host-reads";
import {
  CALC_ENGINE_VERSION,
  CALC_DETAIL_READ,
  CALC_BREAKDOWN_READ,
} from "@pe/fans-contract/fan-calc";
import { body, nativeRead, read, type ReadContext } from "@pe/host-internal/read-graph";
import { sha256Hex } from "@pe/host-core";
import * as contracts from "@pe/fans-contract/contract";
import { networkCalcs } from "@pe/fans-domain/calc/network-calcs";
import { native } from "@pe/host-contracts/agent/handle";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { ductsDesign } from "@pe/duct-systems-contract/ducts";
import { ductsInputsSchema } from "@pe/ducts-contract/duct-inputs";
import {
  ductsRosterRequestSchema,
  ductsRosterResponseSchema,
  ductsCalcOverviewSchema,
  ductsCalcRequestSchema,
  ductsCalcResponseSchema,
  type DuctsCalcOverview,
  type DuctsCalcRequest,
} from "@pe/fans-contract/calc-read";
import { fanClaimSchema, fanCloserSchema, fanEspValuesSchema } from "@pe/fans-contract/fans-inputs";
import { ductsFanCalcSchema } from "@pe/fans-contract/fan-calc-data";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { toGrids } from "@pe/ducts-domain/loss-grid";
import { LOSS_RULES } from "@pe/ducts-domain/loss-rules";
import { suggestRoster } from "@pe/ducts-domain/roster";
import { beyondOf, stoppingUnits } from "@pe/fans-domain/calc/beyond";
import {
  buildChain,
  buildCalc,
  resolveCriteria,
  resolveInputs,
  scopeInputs,
  encounterRulings,
} from "@pe/fans-domain/calc/index";
import type { Chain, Calc as DomainCalc, CalcPath } from "@pe/fans-domain/calc/types";
import { calcBreakdown } from "@pe/fans-domain/calc/calc-breakdown";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { rosterInputs } from "@pe/ducts-domain/roster-inputs";
import { z } from "zod";
import { firmLayer, workLayer } from "@pe/ducts-host/ducts-inputs";
import { ductsInputs } from "@pe/ducts-host/ducts-input-acquisition";
import { followAcceptedJoins, mergeFar } from "@pe/ducts-domain/calc/joins";
import { designLayers } from "@pe/ducts-host/design-layers";
import { catalogs } from "@pe/ducts-host/duct-catalogs";
const fingerprint = (data: unknown) => sha256Hex(canonicalRouteInput([data]));
// Wire reads carry FanClaim, never the domain write capability (contract 3a).
type Calc = Omit<DomainCalc, "claim"> & { claim: import("@pe/fans-contract/fans-inputs").FanClaim };
const snapshotSchema = nativeResponseSchema("ducts.snapshot.walk");
const details = ductsCalcResponseSchema.options;
const enginePath = z.object({
  side: z.enum(["supply", "return"]),
  legIds: z.array(z.string()),
  end: details[4].shape.ends.element,
  knownInWg: z.number(),
  blockerIds: z.array(z.string()),
});
const engineBase = {
  engineVersion: z.literal(
    CALC_ENGINE_VERSION,
    "Retired calc engine; record this calculation again. Recording bytes were not changed.",
  ),
  basis: z.string(),
  legs: details[3].shape.legs,
  blockers: details[4].shape.blockers,
  notes: details[4].shape.notes,
  fittings: details[4].shape.fittings,
  walkedElementIds: details[2].shape.walkedElementIds,
};
/*
 * The engine's own output, kept whole between reads: the claim, the three ESP values, encounters,
 * typed issues and the network hash ride with the numbers, and no completeness boolean exists.
 * Built from the wire parts, which agree except that the wire's fan also carries the rated ESP.
 * Parse at the boundary so readonly engine tuples become the wire schema's owned values.
 */
const engineValue = z.union([
  ductsFanCalcSchema,
  z.object({
    ...engineBase,
    start: z.object({ elementId: z.number(), connector: z.number().optional() }),
    direction: z.enum(["supply", "return"]),
    path: enginePath.nullable(),
  }),
]) satisfies z.ZodType<Calc | Chain>;
const modelSchema = z.object({
  target: ductsRosterRequestSchema.shape.target,
  mode: z.enum(["fan", "chain"]),
  value: engineValue,
  inputs: ductsInputsSchema,
  firm: details[4].shape.firm,
  titles: z.record(z.string(), z.string()),
  beyond: details[2].shape.beyond,
});
type CalcModel = z.infer<typeof modelSchema>;
const tableRequest = {
  ids: [
    ...new Set(
      LOSS_RULES.flatMap((rule) => [
        rule.table,
        ...rule.options,
        ...(rule.fallback ? [rule.fallback] : []),
      ]),
    ),
  ].sort(),
};
const titlesOf = (grids: ReturnType<typeof toGrids>) =>
  Object.fromEntries(
    Object.entries(grids).flatMap(([id, results]) => {
      const title = Object.values(results)[0]?.title;
      return title ? [[id, title]] : [];
    }),
  );
const subject = ({ detail: _detail, basis: _basis, ...args }: DuctsCalcRequest): DuctsCalcRequest =>
  args;
const walk = read("fans.walk", {
  input: nativeRead("ducts.snapshot.walk").input,
  output: z.object({ seed: z.number(), snapshot: snapshotSchema }),
  async run(ctx, args) {
    if (!("selector" in args.request) || args.request.selector?.kind !== "from")
      throw Error("Fan walk requires a seed");
    return {
      seed: args.request.selector.unitId,
      snapshot: (await ctx.read(native("ducts.snapshot.walk"), args)).body,
    };
  },
});
const coveredSeed = (part: z.infer<typeof walk.output>) =>
  [...part.snapshot.nodes, ...part.snapshot.segments].some((element) => element.id === part.seed)
    ? [part.seed]
    : [];
async function price(ctx: ReadContext, request: DuctsCalcRequest) {
  const saved = await ctx.read(designLayers, request.target);
  const design = ductsDesign(saved.ducts, saved.fans),
    work = workLayer(design);
  const criteria = resolveCriteria(work, firmLayer(saved.firm, saved.settings));
  const tolerances = {
    autoJoinGapIn: criteria.autoJoinGapIn.value,
    candidateBoxIn: criteria.healBoxIn.value,
  };
  const { flow } = await ctx.read(ductsInputs, request.target),
    { slots } = flow;
  const acquisition = {
    ...(Object.keys(slots).length ? { slots } : {}),
    selector:
      request.mode === "fan"
        ? { kind: "from" as const, unitId: request.unitId, ...tolerances }
        : {
            kind: "from" as const,
            unitId: request.start.elementId,
            portIndex: request.start.connector,
            ...tolerances,
          },
  };
  const response = await ctx.read(native("ducts.snapshot.walk"), {
    role: "acquire",
    request: acquisition,
    target: { kind: "document", key: request.target },
  });
  const tables = await ctx.read(native("ducts.tables"), {
    role: "acquire",
    request: tableRequest,
    target: { kind: "document", key: request.target },
  });
  if (!response.version || !tables.version)
    throw Error("Ducts read did not return an observation version");
  const catalog = await ctx.read(catalogs, request.target);
  const layersOf = (snapshot: z.infer<typeof snapshotSchema>) => ({
    terminalFlow: flow.terminalFlow,
    snapshot,
    work,
    versions: { Work: saved.revision },
    firm: firmLayer(saved.firm, saved.settings),
    catalogs: catalog.tables,
  });
  const first = response.body;
  const snapshot = await followAcceptedJoins(
    first,
    resolveInputs(layersOf(first)).rulings.joins,
    async (unitId) => {
      const parts = await ctx.collect([unitId], {
        read: walk,
        batch: 1,
        args: ([id]) => ({
          target: { kind: "document" as const, key: request.target },
          role: "join" as const,
          request: {
            ...(Object.keys(slots).length ? { slots } : {}),
            selector: { kind: "from" as const, unitId: id!, ...tolerances },
          },
        }),
        key: (id) => `join:${id}`,
        covered: coveredSeed,
      });
      // A refused necessary join cannot be silently replaced with the near-side snapshot.
      if (!parts[0]) throw Error(`Accepted join at ${unitId} was refused`);
      return parts[0].snapshot;
    },
  );
  const inputs = resolveInputs(layersOf(snapshot)),
    grids = toGrids(tables.body);
  const roster = suggestRoster(snapshot, [], rosterInputs(inputs)),
    ports = [...roster.fans, ...roster.suggestions];
  const endFlow =
    request.mode === "chain" ? inputs.terminals[String(request.end.elementId)]?.cfm.value : null;
  const value =
    request.mode === "fan"
      ? buildCalc({
          terminalFlowNote: flow.terminalFlowNote,
          snapshot,
          grids,
          inputs,
          roster: ports,
          fan: { unitId: request.unitId, portIndex: request.portIndex },
          encounterRulings: encounterRulings({ work }),
          // `hosts` stays unpassed: one read prices one fan, and the engine builds a host's calc where it meets one.
        })
      : buildChain({
          snapshot,
          grids,
          inputs,
          roster: ports,
          start: request.start,
          end: request.end,
          direction: request.direction,
          ...(endFlow != null ? { flowCfm: endFlow } : {}),
        });
  return {
    value,
    inputs,
    grids,
    saved,
    snapshot,
    ports,
    slots,
    tolerances,
    catalog,
    versions: [response.version, tables.version],
  };
}

const calcModel = read("fans.calculation", {
  input: ductsCalcRequestSchema,
  output: modelSchema,
  async run(ctx, request) {
    const { value, inputs, grids, saved, snapshot, ports, slots, tolerances, catalog, versions } =
      await price(ctx, request);
    let beyond: CalcModel["beyond"] = [];
    if (request.mode === "fan") {
      const units = stoppingUnits(value as Calc).map((unit) => unit.unitId);
      const parts = await ctx.collect(units, {
        read: walk,
        batch: 1,
        args: ([unitId]) => ({
          target: { kind: "document" as const, key: request.target },
          role: "beyond" as const,
          request: {
            ...(Object.keys(slots).length ? { slots } : {}),
            selector: { kind: "from" as const, unitId: unitId!, maxHops: 12, ...tolerances },
          },
        }),
        key: (id) => `context:${id}`,
        covered: coveredSeed,
      });
      // The legacy elements contract cannot label an absent context stub, so refuse it rather than omit it.
      if (parts.length !== units.length) throw Error("Beyond context was refused");
      beyond = beyondOf(
        parts.reduce((merged, part) => mergeFar(merged, part.snapshot), snapshot),
        value as Calc,
        (unitId) =>
          ports.find((port) => port.unitId === unitId)?.tag || elementLabeler(snapshot)(unitId),
      );
    }
    // Basis derives from Revit's authoritative document freshness versions + Work/firm/catalog/subject
    // (NEVER the domain calc's wall-clock `snapshot.document.readAt`), so consecutive reads on an
    // unchanged document agree on `basis` and invalidate immediately on `DocumentChanged` (D-010).
    value.basis = fingerprint([
      CALC_ENGINE_VERSION,
      request.target,
      ...versions,
      subject(request),
      saved,
      catalog,
    ]);
    return {
      target: request.target,
      mode: request.mode,
      value: engineValue.parse(value),
      inputs,
      firm:
        "refused" in saved.firm
          ? saved.firm
          : {
              version: firmLayer(saved.firm, saved.settings).version,
              path: saved.firm.path,
              present: saved.firm.present,
            },
      titles: titlesOf(grids),
      beyond,
    };
  },
});
const pathsOf = (value: Calc | Chain): CalcPath[] =>
  "paths" in value ? value.paths : value.path ? [value.path] : [];
/** The typed closer the engine issued for a blocker, by id: data the page acts on, never the prose. */
const typedClosers = (value: Calc | Chain) =>
  new Map(
    ("issues" in value ? value.issues : []).map((issue) => [
      issue.id,
      fanCloserSchema.parse(issue.closer),
    ]),
  );
const compact =
  (closers: ReturnType<typeof typedClosers>) => (value: Calc["blockers"][number]) => ({
    id: value.id,
    ...(closers.has(value.id) ? { typedCloser: closers.get(value.id)! } : {}),
    kind: value.kind,
    elementId: value.elementId,
    ...(value.subject ? { subject: value.subject } : {}),
    ...(value.connector === undefined ? {} : { connector: value.connector }),
    effectInWg: value.effectInWg,
    closer: value.closer.kind,
    ...(value.proposal ? { proposal: value.proposal } : {}),
    ...(value.owner ? { owner: value.owner } : {}),
    ...(value.causedBy ? { causedBy: value.causedBy } : {}),
  });
/** Known blockers first, then the assumed pass's own (R-B consequences cite a known id). */
/** Known first: a blocker the known pass raises is never a consequence of an assumed heal (R-B). */
const allBlockers = (value: Calc | Chain) => {
  const known = new Map(value.blockers.map((b) => [b.id, b]));
  const assumed = "assumed" in value ? value.assumed.blockers.filter((b) => !known.has(b.id)) : [];
  const closers = typedClosers(value);
  return [...known.values(), ...assumed].map((b) =>
    closers.has(b.id) ? { ...b, typedCloser: closers.get(b.id)! } : b,
  );
};

/**
 * The elements one sheet reaches: what it walked (both passes), its fan, and what its blockers
 * stand on (their own element, the candidate or proposal they name). The inputs detail is scoped to
 * these, so every element row it returns is one the page's element snapshot names (UI5).
 */
export function calcReach(value: Calc | Chain): Set<number> {
  return new Set([
    ...value.walkedElementIds,
    ...("fan" in value ? [value.fan.unitId] : [value.start.elementId]),
    ...allBlockers(value).flatMap((b) =>
      [b.elementId, b.closer.candidate?.toElementId, b.proposal?.to.elementId].filter(
        (id): id is number => id != null,
      ),
    ),
  ]);
}

function overview(entry: CalcModel): DuctsCalcOverview {
  const paths = pathsOf(entry.value);
  const sheet = "claim" in entry.value ? entry.value : null;
  const closers = compact(typedClosers(entry.value));
  const side = (name: "supply" | "return") => {
    const ranked = paths
      .map((path, index) => ({ path, index }))
      .filter(({ path }) => path.side === name);
    return {
      paths: ranked.slice(0, 5).map(({ path, index }) => ({
        pathId: String(index),
        end: path.end,
        knownInWg: path.knownInWg,
        legCount: path.legIds.length,
        blockerIds: path.blockerIds,
      })),
      rest: Math.max(0, ranked.length - 5),
    };
  };
  const supply = side("supply"),
    ret = side("return");
  return {
    kind: "overview",
    mode: entry.mode,
    target: entry.target,
    basis: entry.value.basis,
    // Parsed through the wire schemas: the engine's readonly shapes become the wire's, and a malformed claim never leaves.
    ...(sheet
      ? { claim: fanClaimSchema.parse(sheet.claim), espValues: fanEspValuesSchema.parse(sheet.esp) }
      : {}),
    // Rated ESP is the engine's rated value alone.
    fan: sheet ? { ...sheet.fan, ratedEspInWg: sheet.esp.rated.value } : null,
    totals: sheet?.totals ?? null,
    paths: { supply, return: ret },
    blockers: entry.value.blockers.map(closers),
    assumedBlockers: "assumed" in entry.value ? entry.value.assumed.blockers.map(closers) : [],
    next: {
      hint: "Repeat this request with basis and detail. legs needs pathId; elements returns walkedElementIds and, as context only (never priced), a short stub from every port of each unit this fan stops at; inputs returns provenance and full blocker closers; worksheet returns every run and section with its legs. Other paths use their zero-based engine path index.",
      legs: [...supply.paths, ...ret.paths].map(({ pathId }) => ({ kind: "legs", pathId })),
      elements: { kind: "elements" },
      inputs: { kind: "inputs" },
      calcBreakdown: { kind: "worksheet" },
    },
  };
}

async function current(
  ctx: import("@pe/host-internal/read-graph").ReadContext,
  request: DuctsCalcRequest,
) {
  const entry = await ctx.read(calcModel, subject(request));
  if (request.basis && entry.value.basis !== request.basis)
    throw Error("Stale sheet basis; read a new overview before using detail handles");
  return entry;
}
export const fanOverview = read("fans.overview", {
  input: ductsCalcRequestSchema,
  output: ductsCalcOverviewSchema,
  async run(ctx, request) {
    return overview(await current(ctx, request));
  },
});
export const fanElements = read("fans.elements", {
  input: ductsCalcRequestSchema,
  output: details[2],
  async run(ctx, request) {
    const entry = await current(ctx, request);
    return {
      kind: "elements" as const,
      target: entry.target,
      basis: entry.value.basis,
      walkedElementIds: entry.value.walkedElementIds,
      beyond: entry.beyond,
    };
  },
});
export const fanInputs = read("fans.inputs", {
  input: ductsCalcRequestSchema,
  output: details[4],
  async run(ctx, request) {
    const entry = await current(ctx, request);
    return {
      kind: "inputs" as const,
      target: entry.target,
      basis: entry.value.basis,
      inputs: scopeInputs(entry.inputs, calcReach(entry.value)),
      firm: entry.firm,
      ends: [
        ...new Map(
          [
            ...pathsOf(entry.value),
            ...("assumed" in entry.value ? entry.value.assumed.paths : []),
          ].map((path) => [canonicalRouteInput(path.end), path.end]),
        ).values(),
      ],
      fittings: entry.value.fittings,
      tableTitles: entry.titles,
      notes: entry.value.notes,
      blockers: allBlockers(entry.value),
    };
  },
});
export const fanCalcBreakdown = read(CALC_BREAKDOWN_READ, {
  input: ductsCalcRequestSchema,
  output: details[3],
  async run(ctx, request) {
    const entry = await current(ctx, request);
    if (!("assumed" in entry.value))
      throw Error("A worksheet is a fan sheet's; a chain has one path");
    const limit = entry.inputs.criteria.velocityLimitFpm,
      limits = { supply: limit.supply.value, return: limit.return.value };
    const result = calcBreakdown(entry.value, { maxFpm: limits });
    const named = new Set(
      [...result.supply.runs, ...result.return.runs].flatMap((run) => run.legIds),
    );
    return details[3].parse({
      kind: "worksheet",
      target: entry.target,
      basis: entry.value.basis,
      limits: {
        supplyFpm: limits.supply,
        returnFpm: limits.return,
        supplySource: `${limit.supply.source}${limit.supply.ref ? `:${limit.supply.ref}` : ""}`,
        returnSource: `${limit.return.source}${limit.return.ref ? `:${limit.return.ref}` : ""}`,
      },
      ...result,
      legs: Object.fromEntries([...named].map((id) => [id, entry.value.legs[id]])),
    });
  },
});
export const fanLegs = read("fans.legs", {
  input: ductsCalcRequestSchema,
  output: details[1],
  async run(ctx, request) {
    const entry = await current(ctx, request),
      pathId = request.detail?.kind === "legs" ? request.detail.pathId : "";
    const path = pathsOf(entry.value)[Number(pathId)];
    if (!/^(0|[1-9][0-9]*)$/.test(pathId) || !path) throw Error("Unknown sheet path handle");
    return details[1].parse({
      kind: "legs",
      target: entry.target,
      basis: entry.value.basis,
      pathId,
      legs: path.legIds.map((id) => entry.value.legs[id]),
    });
  },
});
/** The existing Pea and Ducts HTTP contract projects the same graph as Fans. */
export const ductCalc = read(CALC_DETAIL_READ, {
  input: ductsCalcRequestSchema,
  output: ductsCalcResponseSchema,
  run(ctx, request): Promise<z.infer<typeof ductsCalcResponseSchema>> {
    switch (request.detail?.kind) {
      case "elements":
        return ctx.read(fanElements, request);
      case "inputs":
        return ctx.read(fanInputs, request);
      case "worksheet":
        return ctx.read(fanCalcBreakdown, request);
      case "legs":
        return ctx.read(fanLegs, request);
      default:
        return ctx.read(fanOverview, request);
    }
  },
});
export const fanRoster = body(acquisition.fanRoster, async function (ctx, { target, mark }) {
  const saved = await ctx.read(designLayers, target),
    design = ductsDesign(saved.ducts, saved.fans);
  const { flow, snapshot: acquired } = await ctx.read(ductsInputs, target),
    { slots } = flow;
  const snapshot = {
    ...acquired,
    nodes: acquired.nodes.filter(
      (node) =>
        ductsRosterResponseSchema.shape.rows.element.shape.uniqueId.safeParse(node.uniqueId)
          .success,
    ),
  };
  const inputs = resolveInputs({
    terminalFlow: flow.terminalFlow,
    snapshot,
    work: workLayer(design),
    versions: { Work: saved.revision },
    firm: firmLayer(saved.firm, saved.settings),
  });
  const roster = suggestRoster(snapshot, [], rosterInputs(inputs)),
    label = elementLabeler(snapshot);
  const activeSlot = slots.terminalFlow;
  const wanted = mark?.trim().toLowerCase();
  return ductsRosterResponseSchema.parse({
    target,
    activeSlot,
    slots: flow.coverage,
    rows: [...roster.fans, ...roster.suggestions]
      .map((port) => {
        const unit = snapshot.nodes.find((node) => node.id === port.unitId);
        return {
          unitId: port.unitId,
          uniqueId: unit?.uniqueId,
          portIndex: port.portIndex,
          mark: port.tag || label(port.unitId),
          level: snapshot.levels.find((level) => level.id === unit?.levelId)?.name ?? null,
          system: unit?.systemName ?? null,
          kind: port.kind,
          side: port.side,
          ratedEspInWg: inputs.units[String(port.unitId)]?.esp.value ?? null,
          confirmed: roster.fans.includes(port),
        };
      })
      .filter((row) => wanted === undefined || row.mark.trim().toLowerCase() === wanted),
  });
});
export const fanPressureRows = body(contracts.overview, async (ctx, { target }) => {
  const roster = await ctx.read(fanRoster, { target });
  const rows = [];
  for (const row of roster.rows) {
    const { value } = await price(ctx, {
      target,
      mode: "fan",
      unitId: row.unitId,
      portIndex: row.portIndex,
    });
    if (!("claim" in value)) throw Error("Fan pricing returned a chain");
    rows.push({
      ...row,
      requiredEspInWg: value.totals.requiredEspInWg,
      complete: value.claim.kind === "complete",
      blockerCount: value.blockers.length,
    });
  }
  return { ...roster, rows };
});

export const networkCalcsBody = body(acquisition.networkCalcs, (_ctx, args) =>
  acquisition.networkCalcs.data.parse(
    networkCalcs(
      args.snapshot,
      toGrids(args.tables),
      args.catalogs,
      args.design,
      args.firm,
      args.revision,
    ),
  ),
);
