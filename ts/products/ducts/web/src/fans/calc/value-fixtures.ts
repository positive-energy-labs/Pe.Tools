import { ductsRosterResponseSchema } from "@pe/ducts-contract/fans/calc-read";
import { ductsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import { fansCalcData, openFanCalcSchema } from "@pe/ducts-contract/product/fans";
import { networkFixtures } from "../../network-fixtures.ts";
import fixture from "../../fixtures/fan-sheet.json";
import { calcState } from "@pe/ducts-domain/fans/calc/state";
import { stableFanKey } from "./model.ts";
import type { DuctSnapshot } from "@pe/ducts-domain/types";

/** Providers answer the same semantic read; selection changes never reuse a per-route seed. */
const provide = (snapshot: DuctSnapshot) => (args: { fan: "all" | readonly string[] }) => {
  const roster = ductsRosterResponseSchema
    .parse(fixture.roster)
    .rows.filter((row) => snapshot.nodes.some((node) => node.id === row.unitId));
  const requested =
    args.fan === "all" ? roster : roster.filter((row) => args.fan.includes(stableFanKey(row)));
  const candidate = openFanCalcSchema.parse({
    overview: fixture.overview,
    inputs: fixture.inputs,
    elements: fixture.elements,
    legs: fixture.legs,
    worstLegs: [],
    calcBreakdown: null,
  });
  const known = requested.flatMap((row) =>
    row.unitId === candidate.overview.fan?.unitId &&
    row.portIndex === candidate.overview.fan.portIndex
      ? [candidate]
      : [],
  );
  const opened = args.fan === "all" ? [] : known;
  const rows =
    args.fan === "all"
      ? roster.map((row) =>
          known.some(
            ({ overview }) =>
              overview.fan?.unitId === row.unitId && overview.fan.portIndex === row.portIndex,
          )
            ? {
                ...row,
                complete: candidate.overview.claim?.kind === "complete",
                requiredEspInWg: candidate.overview.totals?.requiredEspInWg ?? null,
                blockerCount: candidate.overview.blockers.length,
              }
            : row,
        )
      : roster;
  const open = opened[0] ?? null;
  const unknown = requested
    .filter(
      (row) =>
        !known.some(
          (sheet) =>
            sheet.overview.fan?.unitId === row.unitId &&
            sheet.overview.fan.portIndex === row.portIndex,
        ),
    )
    .map(stableFanKey);
  const ductSystemsWork = ductsDocumentSchema.parse({}),
    fansWork = fansDocumentSchema.parse({});
  const data = fansCalcData.parse({
    open,
    opened,
    rows,
    progress: null,
    fans: { ...fixture.roster, rows },
    calcSnapshot: args.fan === "all" ? { kind: "absent" } : snapshot,
    calcView: calcState(open),
    ductSystemsWork,
    ductSystemsRevision: 0,
    // The fixture lane reads no home: every setting cell says its home was not read.
    settings: {},
    fansWork,
    design: ductsDesign(ductSystemsWork, fansWork),
  });
  return {
    data,
    coverage: {
      requested: requested.map(stableFanKey),
      covered: known.map((sheet) =>
        stableFanKey({
          uniqueId: rows.find((row) => row.unitId === sheet.overview.fan!.unitId)!.uniqueId,
          portIndex: sheet.overview.fan!.portIndex,
        }),
      ),
      unknown,
      refused: [],
    },
  };
};
export const calcValueFixtures = Object.fromEntries(
  Object.entries(networkFixtures).map(([name, value]) => [name, provide(value.snapshot)]),
);
