import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "../document-key.ts";
export { documentKeySchema, documentKeyCodec, type DocumentKey } from "../document-key.ts";

export const encodeDocumentKeyForUrl = (key: DocumentKey): string => encodeURIComponent(key);

export const openFenceSchema = z
  .strictObject({
    incarnationId: z.string().min(1),
    openId: z.string().min(1),
    keyEpoch: z.int().nonnegative(),
  })
  .readonly();
export type OpenFence = z.infer<typeof openFenceSchema>;

export const documentActTargetSchema = z
  .strictObject({
    key: documentKeySchema,
    fence: openFenceSchema,
  })
  .readonly();
export type DocumentActTarget = z.infer<typeof documentActTargetSchema>;

export const documentMarkSchema = z.strictObject({
  key: documentKeySchema,
  source: documentKeySchema,
  fence: openFenceSchema,
  changeRevision: z.int().nonnegative(),
  connection: z.string().min(1),
});
export type DocumentMark = z.infer<typeof documentMarkSchema>;

const documentLinkedSourceSchema = z
  .strictObject({
    linkTypeId: z.int(),
    linkName: z.string(),
    targetPath: z.string().nullable().optional(),
    centralModelPath: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    isLoaded: z.boolean(),
    versionKnown: z.boolean(),
    documentVersionGuid: z.string().nullable().optional(),
    numberOfSaves: z.int().nonnegative().nullable().optional(),
    transform: z.array(z.number().finite()).nullable().optional(),
  })
  .readonly();

export const documentBasisSchema = z
  .strictObject({
    key: documentKeySchema,
    source: documentKeySchema,
    fence: openFenceSchema,
    revision: z.int().nonnegative(),
    savedRevision: z.int().nonnegative().nullable().optional(),
    documentVersionGuid: z.string().nullable().optional(),
    numberOfSaves: z.int().nonnegative().nullable().optional(),
    fingerprint: z.string().nullable().optional(),
    linkedSources: z.array(documentLinkedSourceSchema).nullable().optional(),
  })
  .readonly();
export type DocumentBasisRef = z.infer<typeof documentBasisSchema>;

interface BasisIdentity {
  readonly key: string;
  readonly source: string;
  readonly fence: OpenFence;
  readonly revision: number;
}
export const basisConflicts = (asked: BasisIdentity, own: BasisIdentity) =>
  [
    asked.key !== own.key && "key",
    asked.source !== own.source && "source",
    (asked.fence.incarnationId !== own.fence.incarnationId ||
      asked.fence.openId !== own.fence.openId ||
      asked.fence.keyEpoch !== own.fence.keyEpoch) &&
      "fence",
    asked.revision !== own.revision && "revision",
  ].filter((field): field is string => field !== false);

export const documentChangeSpanSchema = z.strictObject({
  before: documentBasisSchema,
  after: documentBasisSchema,
});

export const documentLineageEventSchema = z
  .strictObject({
    lineageId: z.string().min(1),
    seq: z.int().nonnegative(),
    incarnationId: z.string().min(1),
    kind: z.enum(["save-as", "detach", "clone"]),
    fromKey: documentKeySchema,
    toKey: documentKeySchema,
    fromFence: openFenceSchema.nullable(),
    toFence: openFenceSchema.nullable(),
  })
  .readonly();
export type DocumentLineageEvent = z.infer<typeof documentLineageEventSchema>;
