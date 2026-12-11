import { z } from "zod";
import { workKeySchema, type WorkKey } from "./route-state.ts";
import { feedDepSchema, type FeedDep } from "./feed.ts";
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

/** A host read publishes one semantic Value; the envelope never varies by route. */
export const publicationRequest = <S extends z.ZodType>(args: S) =>
  z.object({
    subscription: z.string().min(1).max(128),
    generation: z.number().int().nonnegative(),
    args,
    release: z.boolean().optional(),
    readSet: z.string().optional(),
  });
export const publicationSchema = <S extends z.ZodType>(data: S) =>
  z.object({
    key: z.string(),
    generation: z.number(),
    version: z.number(),
    state: z.enum(["current", "refresh-needed", "superseded"]),
    reason: z.string().optional(),
    refreshCause: z.literal("document-changed").optional(),
    value: z
      .object({
        data,
        evaluation: z.string(),
        inputs: z.string(),
        works: z.array(workKeySchema),
        /** Absent in a publication recorded before deps existed. */
        deps: z.array(feedDepSchema).optional(),
        trace: z.array(z.unknown()),
        coverage: z.object({
          requested: z.array(z.string()),
          unknown: z.array(z.string()),
          covered: z.array(z.string()),
          refused: z.array(z.object({ keys: z.array(z.string()), reason: z.string() })),
        }),
        origin: z.unknown(),
        freshness: z.enum(["current", "refresh-needed"]),
      })
      .nullable(),
  });
/** What `publicationSchema(data)` decodes to, with the data typed. */
export interface Publication<D = unknown> {
  key: string;
  generation: number;
  version: number;
  state: "current" | "refresh-needed" | "superseded";
  reason?: string;
  refreshCause?: "document-changed";
  value: {
    data: D;
    evaluation: string;
    inputs: string;
    /** Work leaves actually reached by this host evaluation, including absent Work. */
    works: WorkKey[];
    /** The canonical deps the evaluation took (Seam 1); absent in an older recording. */
    deps?: FeedDep[];
    coverage: {
      requested: string[];
      covered: string[];
      unknown: string[];
      refused: { keys: string[]; reason: string }[];
    };
    origin: unknown;
    trace: unknown[];
    freshness: "current" | "refresh-needed";
  } | null;
}
export const valueReadRequest = publicationRequest(z.unknown()).extend({ read: z.string().min(1) });
export const valueReadResponse = publicationSchema(z.unknown());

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
