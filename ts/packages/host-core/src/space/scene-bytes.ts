/**
 * Space scene artifact bytes: what a PSC1 picture's header binds (its opening and the focus it
 * draws) and where its verified bytes are read from (a retained capture first, then the disposable
 * cache).
 *
 * Portable: no Node module.
 */
import {
  type DocumentBasisRef,
  documentBasisSchema,
  spaceElementKey,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { z } from "zod";
import { bytesCacheCodec, cacheKey, HEAVY_READ_KINDS } from "../cache/heavy-read-cache.ts";
import { HeavyReadCache } from "../services.ts";
import { SpaceObservations } from "./observations.ts";

const textDecoder = new TextDecoder();

/** The disposable cache key of a projected PSC1 picture, by its own digest. */
export const spaceSceneCacheKey = (sha256: string) =>
  cacheKey(HEAVY_READ_KINDS.spaceScene, "scene", sha256);

export const isPsc1 = (bytes: Uint8Array) =>
  bytes.byteLength >= 8 &&
  new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === 0x31435350;

/** The part of a PSC1 header (C# `SceneMetadata`) the host binds: its opening and what it draws. */
const psc1HeaderSchema = z.looseObject({
  evidence: z.looseObject({
    documentKey: z.string(),
    sources: z.array(
      z.looseObject({
        placement: z.looseObject({ linkUniqueId: z.string().nullish() }),
        revision: z.looseObject({ basis: documentBasisSchema.nullish() }).nullish(),
      }),
    ),
  }),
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

/** The host opening a picture was drawn at (key, source, fence, revision), or null when unnamed. */
export const psc1Basis = (header: Psc1Header): DocumentBasisRef | null =>
  header.evidence.sources.find((s) => !s.placement.linkUniqueId)?.revision?.basis ?? null;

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

/**
 * One PSC1 picture by digest: the retained capture's verified bytes first, then the disposable
 * cache. A retained byte that fails its digest is `corrupt` (never served, never replaced from
 * the cache); bytes that are not a PSC1 picture are not a scene.
 */
export const readSpaceScene = Effect.fn("Space.readScene")(function* (sha256: string) {
  const retained = yield* (yield* SpaceObservations).readVerifiedBlob(sha256 as never);
  if (retained.kind === "corrupt") return retained;
  if (retained.kind === "verified")
    return isPsc1(retained.bytes) ? retained : ({ kind: "missing" } as const);
  const cached = yield* (yield* HeavyReadCache).get(spaceSceneCacheKey(sha256), bytesCacheCodec);
  return Option.isSome(cached) && cached.value.blob.sha256 === sha256 && isPsc1(cached.value.value)
    ? ({ kind: "verified", bytes: cached.value.value } as const)
    : ({ kind: "missing" } as const);
});
