import {
  decode,
  documentKeySchema,
  subjectCode,
  subjectRefCodeSchema,
  uniqueIdSchema,
} from "../subject-ref.ts";

export const spaceElementKey = (handle: {
  uniqueId: string;
  hostDocumentKey: string;
  linkInstanceUniqueId?: string | null;
}) =>
  subjectCode({
    keyKind: "UniqueId",
    key: uniqueIdSchema.parse(handle.uniqueId),
    ...(handle.linkInstanceUniqueId
      ? {
          placement: {
            host: documentKeySchema.parse(handle.hostDocumentKey),
            links: [uniqueIdSchema.parse(handle.linkInstanceUniqueId)],
          },
        }
      : {}),
  });

export const spaceElementKeySchema = subjectRefCodeSchema.refine((code) => {
  const ref = decode(code);
  return ref.ok && ref.value.keyKind === "UniqueId" && ref.value.sub === undefined;
}, "an element key is a UniqueId SubjectRef with no sub");
