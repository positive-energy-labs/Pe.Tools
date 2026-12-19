import {
  decode,
  documentKeySchema,
  subjectCode,
  subjectRefCodeSchema,
  uniqueIdSchema,
} from "../subject-ref.ts";

/**
 * A Space element key (ADR 0035 rule 2): the SubjectRef code `UniqueId:<uid>`, with `placement`
 * the link instance's UniqueId when the scene shows it through a link. The host document key is
 * placement's host slot and appears only for a linked element; a host element's key carries no
 * document at all, so a document mark never changes it. Whether the scene holds the key needs the
 * loaded scene (runtime context, not this contract).
 */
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

/** Only an element: a UniqueId key with no sub. */
export const spaceElementKeySchema = subjectRefCodeSchema.refine((code) => {
  const ref = decode(code);
  return ref.ok && ref.value.keyKind === "UniqueId" && ref.value.sub === undefined;
}, "an element key is a UniqueId SubjectRef with no sub");
