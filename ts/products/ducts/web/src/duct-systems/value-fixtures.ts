import { networkFixtures } from "../network-fixtures.ts";
import { ductsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import {
  ductsOverviewData,
  ductsNetworkData,
  ductsPricingData,
} from "@pe/ducts-contract/duct-systems/ducts-read";
import { pricingValue, pricingWire } from "@pe/ducts-domain/duct-systems/pricing-value";
import { systemList } from "@pe/ducts-domain/duct-systems/system-list";
import { resolveCriteria } from "@pe/ducts-domain/calc/inputs";
import { FIRM_SEED } from "@pe/ducts-domain/input-layers";

// Every declared read projects the same registered snapshot, without native or home reads.
const providers = <D>(
  project: (snapshot: (typeof networkFixtures)[keyof typeof networkFixtures]["snapshot"]) => D,
) =>
  Object.fromEntries(
    Object.entries(networkFixtures).map(([name, fixture]) => [
      name,
      () => ({
        data: project(fixture.snapshot),
        coverage: { requested: [], covered: [], unknown: [], refused: [] },
      }),
    ]),
  );
const network = (snapshot: Parameters<typeof pricingValue>[0]) =>
  ductsNetworkData.parse({
    ...snapshot,
    sourceVersion: "fixture",
    systemReads: { completed: snapshot.systems.map((s) => s.id), missing: [] },
  });
export const overviewFixtures = providers((snapshot) =>
  ductsOverviewData.parse({
    sourceVersion: "fixture",
    rows: systemList(snapshot, null),
  }),
);
export const networkValueFixtures = providers(network);
export const pricingFixtures = providers((snapshot) => {
  const ductSystemsWork = ductsDocumentSchema.parse({}),
    fansWork = fansDocumentSchema.parse({});
  const design = ductsDesign(ductSystemsWork, fansWork);
  const firm = { refused: "no-shared-root" as const };
  return ductsPricingData.parse({
    ...pricingWire(pricingValue(snapshot, [], design)),
    network: network(snapshot),
    ductSystemsWork,
    fansWork,
    design,
    fanRows: [],
    catalogFindings: [],
    criteria: resolveCriteria(null, FIRM_SEED),
    firm,
    settings: {},
  });
});
