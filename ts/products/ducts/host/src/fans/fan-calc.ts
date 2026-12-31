import * as contracts from "@pe/ducts/product/fans";
import { CALC_ENGINE_VERSION } from "@pe/ducts/contract/fans/fan-calc";
import { readValue, defineRead, type ReadR } from "@pe/host-core/reads";
import { Refused, RevitRead } from "@pe/host-core";
import { Effect } from "effect";
import { designLayers, ductsCoreReads, rosterInputsFor } from "../index.ts";
import { fansFingerprint } from "./index.ts";
import { fanRoster } from "@pe/ducts/product/fans";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { ductsInputsSchema } from "@pe/ducts/contract/duct-inputs";
import {
  ductsRosterRequestSchema,
  ductsCalcResponseSchema,
  type DuctsCalcOverview,
  type DuctsCalcRequest,
} from "@pe/ducts/contract/fans/calc-read";
import {
  fanClaimSchema,
  fanCloserSchema,
  fanEspValuesSchema,
} from "@pe/ducts/contract/fans/fans-inputs";
import { ductsFanCalcSchema } from "@pe/ducts/contract/fans/fan-calc-data";
import { elementAddresser } from "@pe/ducts/domain/element-label";
import { toGrids } from "@pe/ducts/domain/loss-grid";
import { LOSS_RULES } from "@pe/ducts/domain/loss-rules";
import { suggestRoster } from "@pe/ducts/domain/roster";
import { beyondOf, stoppingUnits } from "@pe/ducts/domain/fans/calc/beyond";
import {
  buildChain,
  buildCalc,
  resolveCriteria,
  resolveInputs,
  scopeInputs,
  encounterRulings,
} from "@pe/ducts/domain/fans/calc/index";
import type { Chain, Calc as DomainCalc, CalcPath } from "@pe/ducts/domain/fans/calc/types";
import { calcBreakdown } from "@pe/ducts/domain/fans/calc/calc-breakdown";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { rosterInputs } from "@pe/ducts/domain/roster-inputs";
import { z } from "zod";
import { firmLayer, workLayer } from "../ducts-inputs.ts";
import { acquireDuctWalk } from "../walk-owner.ts";
import { countedJoins } from "../duct-systems/ruling-reviews.ts";
import { withRecorded } from "@pe/ducts/domain/rulings";
import { ductsDesign } from "@pe/ducts/contract/duct-systems/ducts";

import { followAcceptedJoins, mergeFar } from "@pe/ducts/domain/calc/joins";

type Calc = Omit<DomainCalc, "claim"> & {
  claim: import("@pe/ducts/contract/fans/fans-inputs").FanClaim;
};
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
type CalcModel = z.infer<typeof modelSchema> & { at: ReturnType<typeof elementAddresser> };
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
const readFailure = (message: string) =>
  new Refused({ next: { kind: "internal" }, problem: "read.failed", status: 500, message });
const project = <A>(make: () => A) =>
  Effect.try({
    try: make,
    catch: (error) => readFailure(error instanceof Error ? error.message : String(error)),
  });
const price = Effect.fn("Fans.price")(function* (request: DuctsCalcRequest) {
  const revit = yield* RevitRead;
  const saved = yield* readValue(designLayers, request.target);
  const revs = { ducts: saved.revision, fans: saved.fansRevision };
  const work = workLayer(saved.design, revs);
  const criteria = resolveCriteria(work, firmLayer(saved.firm, saved.settings));
  const searchBounds = {
    candidateBoxIn: criteria.healBoxIn.value,
  };
  const { flow } = yield* rosterInputsFor(request.target, saved),
    { slots } = flow;
  const acquisition = {
    ...(Object.keys(slots).length ? { slots } : {}),
    selector:
      request.mode === "fan"
        ? { kind: "from" as const, unitId: request.unitId, ...searchBounds }
        : {
            kind: "from" as const,
            unitId: request.start.elementId,
            portIndex: request.start.connector,
            ...searchBounds,
          },
  };
  const response = yield* acquireDuctWalk(request.target, acquisition, { role: "acquire" });
  const tables = yield* revit.native("ducts.tables", {
    via: null,
    role: "acquire",
    request: tableRequest,
    target: { kind: "document", key: request.target },
  });
  if (!response.version || !tables.version)
    return yield* readFailure("Ducts read did not return an observation version");
  const catalog = yield* readValue(ductsCoreReads.catalogs, { target: request.target });
  const base = ductsDesign(saved.ducts, saved.fans);
  const layersOf = (snapshot: z.infer<typeof snapshotSchema>) => ({
    terminalFlow: flow.terminalFlow,
    snapshot,
    work: workLayer(withRecorded(base, countedJoins(snapshot, saved.decisions), saved.rooms), revs),
    versions: { Work: saved.revision },
    firm: firmLayer(saved.firm, saved.settings),
    catalogs: catalog.tables,
  });
  const first = response.body;
  const walk = (unitId: number, role: "join" | "beyond") =>
    acquireDuctWalk(
      request.target,
      {
        ...(Object.keys(slots).length ? { slots } : {}),
        selector: {
          kind: "from",
          unitId,
          ...searchBounds,
          ...(role === "beyond" ? { maxHops: 12 } : {}),
        },
      },
      { role },
    ).pipe(Effect.map((answer) => answer.body));
  const context = yield* Effect.context<ReadR>();
  const snapshot = yield* Effect.tryPromise({
    try: (signal) =>
      followAcceptedJoins(
        first,
        (s) => resolveInputs(layersOf(s)).rulings.joins,
        (id) => Effect.runPromiseWith(context)(walk(id, "join"), { signal }),
      ),
    catch: (error) =>
      error instanceof Refused
        ? error
        : new Refused({
            next: { kind: "internal" },
            problem: "fans.join",
            status: 500,
            message: String(error),
          }),
  });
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
    walk,
    walkKey: response.walkOwnerKey,
    catalog,
    versions: [response.version, tables.version],
  };
});
const calcModel = Effect.fn("Fans.model")(function* (request: DuctsCalcRequest) {
  const { value, inputs, grids, saved, snapshot, ports, walk, walkKey, catalog, versions } =
    yield* price(subject(request));
  const at = elementAddresser(snapshot);
  let beyond: CalcModel["beyond"] = [];
  if (request.mode === "fan") {
    const units = stoppingUnits(value as Calc).map((unit) => unit.unitId);
    const parts = yield* Effect.forEach(units, (id) => walk(id, "beyond"));
    beyond = beyondOf(
      parts.reduce((merged, part) => mergeFar(merged, part), snapshot),
      value as Calc,
      (unitId) => ports.find((port) => port.unitId === unitId)?.tag || at(unitId).label,
    );
  }
  const consumedWorkRevisions = { ducts: saved.revision, fans: saved.fansRevision };
  value.basis = fansFingerprint([
    CALC_ENGINE_VERSION,
    request.target,
    walkKey,
    ...versions,
    consumedWorkRevisions,
    subject(request),
    saved,
    catalog,
  ]);
  const model = modelSchema.parse({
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
  });
  return { ...model, at };
});
const pathsOf = (value: Calc | Chain): CalcPath[] =>
  "paths" in value ? value.paths : value.path ? [value.path] : [];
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
const allBlockers = (value: Calc | Chain) => {
  const known = new Map(value.blockers.map((b) => [b.id, b]));
  const assumed = "assumed" in value ? value.assumed.blockers.filter((b) => !known.has(b.id)) : [];
  const closers = typedClosers(value);
  return [...known.values(), ...assumed].map((b) =>
    closers.has(b.id) ? { ...b, typedCloser: closers.get(b.id)! } : b,
  );
};

const addressed = <T extends { elementId: number }>({ at }: CalcModel, value: T) => ({
  ...value,
  ...at(value.elementId),
});

function calcReach(value: Calc | Chain): Set<number> {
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
  const closer = compact(typedClosers(entry.value));
  const closers = (blocker: Parameters<typeof closer>[0]) => addressed(entry, closer(blocker));
  const side = (name: "supply" | "return") => {
    const ranked = paths
      .map((path, index) => ({ path, index }))
      .filter(({ path }) => path.side === name);
    return {
      paths: ranked.slice(0, 5).map(({ path, index }) => ({
        pathId: String(index),
        end: addressed(entry, path.end),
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
    warnings: [
      ...entry.value.notes.filter((n) => n.kind === "flow-conflict").map((n) => n.text),
      ...new Set(
        Object.values(entry.value.legs).flatMap((l) =>
          l.lossSource.kind === "default" && l.lossInWg
            ? [`Default ${l.kind} drop ${l.lossInWg} in-wg (${l.lossSource.ref})`]
            : [],
        ),
      ),
      ...new Set(
        entry.value.fittings.flatMap((f) =>
          f.table && (f.tableSource === "default" || f.tableSource === "fallback")
            ? [`${f.rule} uses ${f.tableSource} table ${f.table}`]
            : [],
        ),
      ),
    ],
    mode: entry.mode,
    target: entry.target,
    basis: entry.value.basis,
    ...(sheet
      ? { claim: fanClaimSchema.parse(sheet.claim), espValues: fanEspValuesSchema.parse(sheet.esp) }
      : {}),
    fan: sheet
      ? { ...sheet.fan, ...entry.at(sheet.fan.unitId), ratedEspInWg: sheet.esp.rated.value }
      : null,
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

const current = Effect.fn("Fans.current")(function* (request: DuctsCalcRequest) {
  const entry = yield* calcModel(request);
  if (request.basis && entry.value.basis !== request.basis)
    return yield* readFailure("Stale sheet basis; read a new overview before using detail handles");
  return entry;
});
function elements(entry: CalcModel) {
  return {
    kind: "elements" as const,
    target: entry.target,
    basis: entry.value.basis,
    walkedElementIds: entry.value.walkedElementIds,
    beyond: entry.beyond,
  };
}

function inputs(entry: CalcModel) {
  return {
    kind: "inputs" as const,
    target: entry.target,
    basis: entry.value.basis,
    inputs: scopeInputs(entry.inputs, calcReach(entry.value), entry.at),
    firm: entry.firm,
    ends: [
      ...new Map(
        [
          ...pathsOf(entry.value),
          ...("assumed" in entry.value ? entry.value.assumed.paths : []),
        ].map((path) => [canonicalRouteInput(path.end), addressed(entry, path.end)]),
      ).values(),
    ],
    fittings: entry.value.fittings,
    tableTitles: entry.titles,
    notes: entry.value.notes,
    blockers: allBlockers(entry.value).map((blocker) => addressed(entry, blocker)),
  };
}

function breakdown(entry: CalcModel) {
  if (!("assumed" in entry.value))
    throw Error("A worksheet is a fan sheet's; a chain has one path");
  const limit = entry.inputs.criteria.velocityLimitFpm,
    limits = { supply: limit.supply.value, return: limit.return.value };
  const result = calcBreakdown(entry.value, { maxFpm: limits });
  const named = (side: typeof result.supply) => ({
    ...side,
    runs: side.runs.map((run) => ({ ...run, end: addressed(entry, run.end) })),
  });
  const legIds = new Set(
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
    supply: named(result.supply),
    return: named(result.return),
    legs: Object.fromEntries(
      [...legIds].map((id) => [id, addressed(entry, entry.value.legs[id]!)]),
    ),
  });
}

function legs(entry: CalcModel, pathId: string) {
  const path = pathsOf(entry.value)[Number(pathId)];
  if (!/^(0|[1-9][0-9]*)$/.test(pathId) || !path) throw Error("Unknown sheet path handle");
  return details[1].parse({
    kind: "legs",
    target: entry.target,
    basis: entry.value.basis,
    pathId,
    legs: path.legIds.map((id) => addressed(entry, entry.value.legs[id]!)),
  });
}

export const fanCalcBreakdown = defineRead(contracts.calcBreakdown, (args) =>
  Effect.flatMap(current(args), (entry) => project(() => breakdown(entry))),
);
export const ductCalc = defineRead(contracts.calcDetail, (args) =>
  Effect.flatMap(current(args), (entry) =>
    project(() => {
      switch (args.detail?.kind) {
        case "elements":
          return elements(entry);
        case "inputs":
          return inputs(entry);
        case "worksheet":
          return breakdown(entry);
        case "legs":
          return legs(entry, args.detail.pathId);
        default:
          return overview(entry);
      }
    }),
  ),
);
export const openFan = Effect.fn("Fans.open")(function* (
  target: DuctsCalcRequest["target"],
  unitId: number,
  portIndex: number,
  calcPath?: string | null,
) {
  const entry = yield* calcModel({ target, mode: "fan", unitId, portIndex });
  const sheet = overview(entry);
  const worst = (["supply", "return"] as const).flatMap((side) =>
    sheet.totals?.[side].worstPath != null && sheet.paths[side].paths[0]
      ? [sheet.paths[side].paths[0].pathId]
      : [],
  );
  const paths = [...new Set([...worst, ...(calcPath ? [calcPath] : [])])];
  const rows = yield* project(() => paths.map((id) => legs(entry, id)));
  return {
    overview: sheet,
    elements: elements(entry),
    inputs: inputs(entry),
    calcBreakdown: breakdown(entry),
    legs: rows[calcPath ? paths.indexOf(calcPath) : 0] ?? null,
    worstLegs: rows.slice(0, worst.length),
  };
});
export const fanPressureRows = defineRead(
  contracts.overview,
  Effect.fn("Fans.pressures")(function* ({ target }) {
    const roster = yield* readValue(fanRoster, { target });
    const rows = [];
    for (const row of roster.rows) {
      const { value } = yield* price({
        target,
        mode: "fan",
        unitId: row.unitId,
        portIndex: row.portIndex,
      });
      if (!("claim" in value)) return yield* readFailure("Fan pricing returned a chain");
      rows.push({
        ...row,
        requiredEspInWg: value.totals.requiredEspInWg,
        complete: value.claim.kind === "complete",
        blockerCount: value.blockers.length,
      });
    }
    return { ...roster, rows };
  }),
);
