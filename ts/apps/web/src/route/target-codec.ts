import { documentKeyCodec, type DocumentKey } from "@pe/host-contracts/agent";

/** The router has already decoded the query component. The SDK key is opaque here. */
export const parseTarget = (target: string | null | undefined): DocumentKey | null =>
  documentKeyCodec.safeParse(target).data ?? null;
