import type { z } from "zod";
import type {
  Author,
  ExecutionTarget,
  Many,
  PicturePage,
  ReadingState,
  RouteStatePatch,
  SubjectRefCode,
} from "@pe/host-contracts/agent";
import { hostRead } from "@pe/host-contracts/agent/route";
import { product } from "@pe/ducts-contract/product/duct-systems";
import type { FanScope } from "@pe/ducts-contract/fan-scope.neutral";
import type { WorkPatchError } from "../context.ts";
import { lazyFixtures, withReadFixtures } from "../fixture-registry.ts";

const fixtures = lazyFixtures(() => import("./value-fixtures.ts"));
const declared = product.routes["duct-systems"];
export const { fields } = declared;
export const roster = withReadFixtures(
  declared.reads.roster,
  hostRead(product.readings.overview.handle, () => fixtures().then((m) => m.overviewFixtures)),
);
export const network = withReadFixtures(
  declared.reads.network,
  hostRead(product.readings.network.handle, () => fixtures().then((m) => m.networkValueFixtures)),
);
export const pricing = withReadFixtures(
  declared.core,
  hostRead(product.readings.pricing.handle, () => fixtures().then((m) => m.pricingFixtures)),
);

export type DuctsPricingData = z.output<typeof pricing.output>["value"];
export type DuctsNetworkData = z.output<typeof network.output>["value"];
export type DuctsRosterData = z.output<typeof roster.output>["value"];
export type DuctsWorkDoc = z.output<typeof product.work.schema>;

/** A Work cell as `work.at` hands it (the app's `workCellAt`): what this screen reads of it. */
export type CellHandle = {
  readonly value: { readonly edit?: { readonly value?: unknown; readonly by?: Author } };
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
  readonly search?: Readonly<Record<string, unknown>>;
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
