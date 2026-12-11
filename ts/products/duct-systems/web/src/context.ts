import type { z } from "zod";
import type {
  ExecutionTarget,
  Many,
  PicturePage,
  ReadingState,
  RouteStatePatch,
  SubjectRefCode,
} from "@pe/host-contracts/agent";
import { hostRead } from "@pe/host-contracts/agent/route";
import { product } from "@pe/duct-systems-contract/product";
import type { FanScope } from "@pe/ducts-contract/fan-scope.neutral";
import type { WorkPatchError } from "@pe/ducts-web/context";
import { lazyFixtures } from "@pe/ducts-web/registry";

const fixtures = lazyFixtures(() => import("./value-fixtures.ts"));
const declared = product.routes["duct-systems"];
const withFixture = <R extends { key: string }, F extends { key: string }>(read: R, source: F) => ({
  ...source,
  ...read,
  fixtures: (source as { fixtures?: unknown }).fixtures,
  source: (source as { source?: unknown }).source,
});

export const { fields } = declared;
export const roster = withFixture(
  declared.reads.roster,
  hostRead(product.readings.overview.handle, () => fixtures().then((m) => m.overviewFixtures)),
);
export const network = withFixture(
  declared.reads.network,
  hostRead(product.readings.network.handle, () => fixtures().then((m) => m.networkValueFixtures)),
);
export const pricing = withFixture(
  declared.core,
  hostRead(product.readings.pricing.handle, () => fixtures().then((m) => m.pricingFixtures)),
);

export type DuctsPricingData = NonNullable<z.output<typeof pricing.output>["value"]>["data"];
export type DuctsNetworkData = NonNullable<z.output<typeof network.output>["value"]>["data"];
export type DuctsRosterData = NonNullable<z.output<typeof roster.output>["value"]>["data"];
export type DuctsWorkDoc = z.output<typeof product.work.schema>;

/** A Work cell as `work.at` hands it (the app's `workCellAt`): what this screen reads of it. */
export type CellHandle = {
  readonly value: { readonly edit?: { readonly value?: unknown; readonly by?: "human" | "pea" } };
  readonly refusal: string | null;
  stage(value: unknown, history?: { label?: string }): Promise<{ message: string } | null>;
  clear(history?: { label?: string }): Promise<{ message: string } | null>;
};

export interface DuctsWorkAccess {
  readonly state: ReadingState<DuctsWorkDoc>;
  readonly revision: number | null;
  readonly at: (path: readonly [string, ...string[]]) => CellHandle;
  readonly patch: (
    patches: readonly RouteStatePatch[],
    history?: unknown,
  ) => Promise<WorkPatchError>;
}

export interface DuctsPaneProps {
  readonly target: ExecutionTarget | null;
  readonly pricing: ReadingState<DuctsPricingData>;
  readonly network: ReadingState<DuctsNetworkData>;
  readonly work: DuctsWorkAccess;
  readonly system: Many<SubjectRefCode>;
  readonly fan: FanScope | null;
  readonly pose: Pick<PicturePage, "layers" | "encoding">;
  readonly selected: readonly string[];
  readonly onSelect: (id: string) => void;
  readonly onPose: (patch: Partial<PicturePage>) => void;
  readonly onQuery: (patch: Record<string, unknown>) => void;
}
