import {
  documentKeyCodec,
  type DocumentKey,
  type OpenFence,
} from "../../src/agent/document-key.ts";

/**
 * Synthetic SDK identity for a test document. The label is the whole key: it never encodes a
 * session or an openId, so one fixture document keeps its key across a simulated reopen.
 */
export const fixtureDocumentKey = (label: string): DocumentKey => documentKeyCodec.decode(label);

/** One open lifetime. A simulated reopen passes a new openId (and incarnation after a restart). */
export const fixtureFence = ({
  incarnationId = "test-revit",
  openId,
  keyEpoch = 0,
}: {
  readonly incarnationId?: string;
  readonly openId: string;
  readonly keyEpoch?: number;
}): OpenFence => ({ incarnationId, openId, keyEpoch });
