import { Effect } from "effect";
import { FeedDeps, Refused, RequestIdentity } from "@pe/host-core";
import { product } from "@pe/ducts-contract/product/fans";
import { readCatalogs } from "../duct-catalogs.ts";
import { workElementId } from "@pe/ducts-domain/work-subject";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { ductWriteEvidence } from "@pe/ducts-domain/write-evidence";
import { ductsPricingData } from "@pe/ducts-contract/duct-systems/ducts-read";
import { type DuctsApplyInput } from "@pe/ducts-contract/duct-systems/ducts";
import { type FanClaim } from "@pe/ducts-contract/fans/fans-inputs";
import { fanWriteScopeMessage } from "@pe/ducts-contract/fans/fans";

import { TABLE_IDS } from "@pe/ducts-domain/table-ids";
import { toGrids } from "@pe/ducts-domain/loss-grid";
import { stagedValues } from "@pe/ducts-contract/duct-systems/ducts";

import type { DuctSnapshot } from "@pe/ducts-domain/types";

import { productRefusal, productTry } from "@pe/host-internal/product-command";

import {
  buildCalc,
  encounterRulings,
  mintWriteRequest,
  resolveInputs,
  type BuildCalcInput,
  type DomainClaim,
  type FanWriteContext,
  type CalcSnapshot,
} from "@pe/ducts-domain/fans/calc/index";
import { followAcceptedJoins } from "@pe/ducts-domain/calc/joins";
import { pendingRulings, storeRulings, withStoredRulings } from "@pe/ducts-domain/rulings";
import { suggestRoster } from "@pe/ducts-domain/roster";
import { workLayer } from "../ducts-inputs.ts";

import {
  scopeApplyRequest,
  appliedCellPaths,
  fanApplyRows,
  fanWriteCells,
  type FanApplyRows,
} from "@pe/ducts-domain/staged";
import type { DuctsApply } from "@pe/host-contracts/generated";

import {
  ductActionBody,
  type DuctActionPreparation,
  type ReadSnapshot,
} from "../action-runtime.ts";
const lossPlanRefusal = (writes: DuctsApply.Res.Response["writes"]) =>
  writes.some((w) => w.outcome === "refused")
    ? [...new Set(writes.filter((w) => w.outcome === "refused").map((w) => w.reason))].join("; ")
    : null;

const lossSnapshot = Effect.fn("Fans.lossSnapshot")(function* (
  intent: { walk?: { unitId: number; portIndex: number } } | undefined,
  read: ReadSnapshot,
) {
  if (!intent?.walk) return yield* productRefusal(fanWriteScopeMessage);
  const snapshot = yield* read({ kind: "from", unitId: intent.walk.unitId });
  if (snapshot.walk?.truncated)
    return yield* productRefusal(
      "The fan walk is truncated; no writes can be previewed from this scope",
    );
  return snapshot;
});

function claimRefusal(claim: FanClaim): string | null {
  if (claim.kind === "complete") return null;
  const held =
    claim.kind === "to-boundary"
      ? claim.boundaries.map(
          (b) =>
            `${b.verdict} tie-in at element ${b.elementId} connector ${b.connector} into unit ${b.host.unitId}`,
        )
      : [
          ...claim.coverage.map(
            (gap) =>
              `${gap.kind}${gap.elementId == null ? "" : ` at element ${gap.elementId}`} (${gap.ref})`,
          ),
          ...claim.blockingIds,
        ];
  return `Nothing is written from a ${claim.kind} fan calc (known ${claim.knownInWg} in-wg): ${held.join("; ") || "no reason was given"}`;
}

function fanWriteRequest(input: BuildCalcInput, context: FanWriteContext) {
  const sheet = buildCalc(input),
    claim = sheet.claim;
  if (claim.kind !== "complete")
    throw productRefusal(claimRefusal(claim) ?? "", "ducts.claim-incomplete");
  try {
    ductsPricingData.shape.calcs.element.parse(sheet);
    return { claim, legs: sheet.legs, ...mintWriteRequest(claim, sheet, input, context) };
  } catch (error) {
    throw productRefusal(
      error instanceof Error ? error.message : String(error),
      "ducts.mint-refused",
    );
  }
}

function unwrittenCells(
  request: Pick<DuctsApplyInput, FanApplyRows>,
  cells: readonly (readonly [string, string])[],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
): (readonly [string, string])[] {
  return cells.filter(([segment, key]) =>
    fanApplyRows.some(
      ({ cell, rows }) =>
        cell === segment && !request[rows].some((row) => row.id === workElementId(snapshot, key)),
    ),
  );
}

function unwrittenReason(
  staged: ReturnType<typeof stagedValues>,
  [segment, key]: readonly [string, string],
) {
  const cells = staged[segment as keyof typeof staged] as Record<string, unknown> | undefined;
  return cells && key in cells
    ? "staged, but this scope derives no write for it"
    : "no staged edit: its Work cell is empty (published, restored or never staged); stage it again to write it";
}

function fanRulings(
  design: DuctActionPreparation["design"],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments" | "store">,
  appliedAt: string,
) {
  const { roles } = storeRulings(
    stagedValues(withStoredRulings(design, snapshot.store, snapshot), design),
    snapshot.store,
    appliedAt,
    snapshot,
  );
  return {
    rulings: { roles },
    storeDeletes: {
      roles: Object.keys(snapshot.store?.roles ?? {}).filter((id) => !(id in roles)),
    },
  };
}

const prepareLosses = Effect.fn("Fans.prepareLosses")(function* (p: DuctActionPreparation) {
  let {
    intent,
    read,
    readNative,
    snapshot,
    design,
    doc,
    fans,
    firm,
    pointer,
    deps,
    appliedAt,
    flow,
  } = p;

  const walk = intent.walk;
  if (!walk) return yield* productRefusal(fanWriteScopeMessage);
  const tables = yield* readNative("ducts.tables", { ids: TABLE_IDS });
  const grids = toGrids(tables);
  const catalogs = yield* readCatalogs(deps.files, pointer);
  const work = workLayer(design);
  const context = yield* Effect.context<RequestIdentity | FeedDeps>();
  const inputOf = Effect.fn("Fans.peerInputs")(function* (
    fan: { unitId: number; portIndex: number },
    near: DuctSnapshot,
  ) {
    const layers = (s: DuctSnapshot) => ({
      terminalFlow: flow?.terminalFlow,
      snapshot: s,
      firm,
      store: s.store ?? undefined,
      work,
      catalogs: catalogs.tables,
    });
    const walked = yield* Effect.tryPromise({
      try: (signal) =>
        followAcceptedJoins(near, resolveInputs(layers(near)).rulings.joins, (unitId) =>
          Effect.runPromiseWith(context)(read({ kind: "from", unitId }), { signal }),
        ),
      catch: (error) =>
        error instanceof Refused
          ? error
          : productRefusal(error instanceof Error ? error.message : String(error), "fans.join"),
    });
    const inputs = resolveInputs(layers(walked));
    const roster = suggestRoster(walked, [], {
      kinds: Object.fromEntries(
        Object.entries(inputs.units).flatMap(([id, u]) =>
          u.kind.status === "valid" ? [[id, u.kind.value]] : [],
        ),
      ),
      roles: Object.fromEntries(
        Object.entries(inputs.units).flatMap(([id, u]) =>
          u.role.status === "valid" ? [[id, u.role.value]] : [],
        ),
      ),
    });
    return {
      walked,
      input: {
        terminalFlowNote: flow?.terminalFlowNote,
        snapshot: walked,
        fan,
        roster: [...roster.fans, ...roster.suggestions],
        grids,
        inputs,
        encounterRulings: encounterRulings({ work }),
      } satisfies BuildCalcInput,
    };
  });
  const { walked, input } = yield* inputOf(walk, snapshot);
  snapshot = walked;
  if (snapshot.walk?.truncated)
    return yield* productRefusal(
      "The fan walk or an accepted continuation is truncated; no writes can be previewed",
    );
  const cohorts: CalcSnapshot["parameterCohorts"] = snapshot.parameterCohorts;
  const peers =
    cohorts
      ?.find(
        (c) =>
          c.owner.kind === "type" &&
          c.parameter === snapshot.slots.requiredEsp &&
          c.members.some((m) => m.elementId === walk.unitId),
      )
      ?.members.filter((m) => m.elementId !== walk.unitId) ?? [];
  const peerClaims = new Map<number, DomainClaim>();
  for (const { elementId: unitId } of peers)
    peerClaims.set(
      unitId,
      buildCalc(
        (yield* inputOf(
          { unitId, portIndex: walk.portIndex },
          yield* read({ kind: "from", unitId }),
        )).input,
      ).claim,
    );
  const staged = fanWriteCells(fans, snapshot);
  const cells = [...(doc.writeIntent.edit?.value?.cells ?? []), ...staged];
  const { claim, legs, request, fittingRules } = yield* productTry("ducts.mint-refused", () =>
    fanWriteRequest(input, {
      appliedAt: appliedAt ?? "",
      slots: snapshot.slots,
      peerClaims,
      ...fanRulings(design, snapshot, appliedAt ?? ""),
    }),
  );
  const scoped = scopeApplyRequest(request, snapshot.store, cells, snapshot, fittingRules);
  const fittingIds = new Set(scoped.fittings.map((fitting) => fitting.id));
  for (const { elementId, evidence } of Object.values(legs)) {
    if (!fittingIds.has(elementId) || evidence.kind !== "coefficient") continue;
    const { rule, table } = evidence;
    if (snapshot.store?.rules?.[rule]?.table?.toUpperCase() !== table.toUpperCase())
      return yield* productRefusal(
        `Rule ${rule} uses table ${table}. Save it on /duct-systems before writing its fitting coefficients.`,
        "ducts.rule-unsaved",
      );
  }
  const unwritten = unwrittenCells(scoped, cells, snapshot);
  if (unwritten.length)
    return yield* productRefusal(
      `These requested cells derive no write in this scope: ${unwritten
        .map((cell) => `${cell.join("/")} (${unwrittenReason(stagedValues(doc, fans), cell)})`)
        .join("; ")}`,
    );
  const label = elementLabeler(snapshot, { unique: true });
  return {
    cells,
    subjects: Object.fromEntries(staged.map(([, k]) => [k, String(workElementId(snapshot, k))])),
    input: scoped as unknown as Record<string, unknown>,
    nothingToWrite:
      !pendingRulings(design, snapshot.store, snapshot).some(
        (delta) => delta.segment === "roles",
      ) &&
      [
        scoped.fittings,
        scoped.terminals,
        scoped.components,
        scoped.equipment,
        scoped.terminalFlows,
        scoped.equipmentFlows,
      ].every((rows) => rows.length === 0),
    labels: Object.fromEntries(snapshot.nodes.map((n) => [String(n.id), label(n.id)])),
    claim: { basis: claim.basis, requiredEspInWg: claim.requiredEspInWg },
    dependencies: {
      snapshot: ductWriteEvidence(snapshot),
      grids,
      catalogs: catalogs.tables,
      firm,
    },
  };
});

export const fanLosses = ductActionBody(
  {
    snapshot: lossSnapshot,
    derive: prepareLosses,
    entry: {
      key: "ducts.apply",
      native: "ducts.apply.plan",
      refusePlan: (value) => lossPlanRefusal((value as DuctsApply.Res.Response).writes),
      retires: (input, value, subjects, cells) =>
        appliedCellPaths(
          input as unknown as DuctsApplyInput,
          value as DuctsApply.Res.Response,
          subjects,
          cells,
        ),
    },
  },
  product.tool,
);
