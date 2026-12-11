import { z } from "zod";
import { feedDepSchema, type FeedDep } from "./feed.ts";
import { workKeySchema, type WorkKey } from "./route-state.ts";
import { sourceProvenanceSchema, type SourceProvenance } from "./input-lane.ts";

export type ReadingLoad = Readonly<{
  alone?: true;
  freshBy?: readonly ["document-mark"];
  slow?: string;
}>;

export type QueueHolder = Readonly<{
  requestId: string;
  operationKey: string;
  label: string;
}> | null;
export const queueHolderSchema = z
  .object({
    requestId: z.string(),
    operationKey: z.string(),
    label: z.string(),
  })
  .nullable();

/**
 * The stateless read door (Seam 1): `reads.value` taking `{read, args}`. The host keeps nothing per
 * reader. `seq` is the last fact the host had committed before it evaluated; `deps` is every
 * canonical dep the evaluation took (immutable inputs contribute none). A reader holds both and
 * re-reads when `/feed` carries a later fact naming one of its deps (`staleUnder`), or on a gap.
 */
export const statelessReadRequest = z.strictObject({
  read: z.string().min(1),
  args: z.unknown(),
});
export type StatelessReadRequest = z.infer<typeof statelessReadRequest>;
/** The input lane a value was read on: live, a fixture, or a recording at one point. */
export const ranOnSchema = sourceProvenanceSchema;
export type RanOn = SourceProvenance;
export const statelessReadResponse = <S extends z.ZodType>(value: S) =>
  z.strictObject({
    value,
    seq: z.number().int().nonnegative(),
    deps: z.array(feedDepSchema),
    ranOn: ranOnSchema,
    evaluation: z.string().min(1),
  });
export interface StatelessRead<D = unknown> {
  value: D;
  seq: number;
  deps: FeedDep[];
  ranOn: RanOn;
  evaluation: string;
}

/**
 * The Works a read took, from its `work:` deps: what a Timeline steps beside the owner. Inverts each
 * `workKey` spelling (`<route>/document:<key>`, `<route>/workspace:<work>`, `<route>/target:`); a
 * file Work is no `WorkKey` and stays out.
 */
export const readWorks = (deps: readonly FeedDep[]): WorkKey[] =>
  deps.flatMap((dep) => {
    const [, route, binding, rest] =
      /^work:([^/:\s]+)\/(document|workspace|target):(.*)$/.exec(dep) ?? [];
    const key = workKeySchema.safeParse(
      binding === "target"
        ? { binding: "host", route, target: null }
        : binding === "workspace"
          ? { binding, route, target: null, work: rest }
          : { binding, route, target: rest },
    );
    return route && key.success ? [key.data] : [];
  });
