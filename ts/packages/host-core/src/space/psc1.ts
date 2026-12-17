import { spaceElementKey } from "@pe/host-contracts/agent";
import { z } from "zod";

const textDecoder = new TextDecoder();

export const isPsc1 = (bytes: Uint8Array) =>
  bytes.byteLength >= 8 &&
  new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === 0x31435350;

/** The part of a PSC1 header (C# `SceneMetadata`) the host binds: its opening and what it draws. */
const psc1HeaderSchema = z.looseObject({
  evidence: z.looseObject({ documentKey: z.string(), revision: z.number().nullable() }),
  elements: z.array(
    z.looseObject({
      focus: z.boolean(),
      handle: z.looseObject({
        uniqueId: z.string(),
        linkInstanceUniqueId: z.string().nullish(),
      }),
    }),
  ),
});
export type Psc1Header = z.output<typeof psc1HeaderSchema>;

/** The header metadata of PSC1 bytes, or null when they are not a readable picture. */
export const readPsc1Header = (bytes: Uint8Array): Psc1Header | null => {
  if (!isPsc1(bytes)) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0, true);
  if (8 + length > bytes.byteLength) return null;
  try {
    const parsed = psc1HeaderSchema.safeParse(
      JSON.parse(textDecoder.decode(bytes.subarray(8, 8 + length))),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** Whether a picture draws `subject` (a Space element key) as one of its focus elements. */
export const drawsFocus = (header: Psc1Header, subject: string) =>
  header.elements.some((e) => {
    if (!e.focus) return false;
    try {
      return (
        spaceElementKey({
          uniqueId: e.handle.uniqueId,
          hostDocumentKey: header.evidence.documentKey,
          linkInstanceUniqueId: e.handle.linkInstanceUniqueId,
        }) === subject
      );
    } catch {
      return false;
    }
  });
