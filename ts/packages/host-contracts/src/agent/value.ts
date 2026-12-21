import { z } from "zod";
import { feedDepSchema, type FeedDep } from "./feed.ts";
import { parseWorkKey, type WorkKey } from "./route-state.ts";
import { sourceProvenanceSchema, type SourceProvenance } from "./input-lane.ts";

export type ReadingLoad = Readonly<{
  alone?: true;
  freshBy?: readonly ["document-mark"];
  slow?: string;
}>;

export const statelessReadRequest = z.strictObject({
  read: z.string().min(1),
  args: z.unknown(),
});
const ranOnSchema = sourceProvenanceSchema;
export type RanOn = SourceProvenance;
export const statelessReadResponse = <S extends z.ZodType>(value: S) =>
  z.strictObject({
    value,
    seq: z.number().int().nonnegative(),
    deps: z.array(feedDepSchema),
    ranOn: ranOnSchema,
    evaluation: z.string().min(1),
  });
export const statelessReadAnswer = statelessReadResponse(z.unknown());
export interface StatelessRead<D = unknown> {
  value: D;
  seq: number;
  deps: FeedDep[];
  ranOn: RanOn;
  evaluation: string;
}

export const readWorks = (deps: readonly FeedDep[]): WorkKey[] =>
  deps.flatMap((dep) => {
    const key = dep.startsWith("work:") ? parseWorkKey(dep.slice("work:".length)) : null;
    return key ? [key] : [];
  });
