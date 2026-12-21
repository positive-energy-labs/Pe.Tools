import {
  documentKeyCodec,
  type DocumentKey,
  type OpenFence,
} from "../../src/agent/document-key.ts";

export const fixtureDocumentKey = (label: string): DocumentKey => documentKeyCodec.decode(label);

export const fixtureFence = ({
  incarnationId = "test-revit",
  openId,
  keyEpoch = 0,
}: {
  readonly incarnationId?: string;
  readonly openId: string;
  readonly keyEpoch?: number;
}): OpenFence => ({ incarnationId, openId, keyEpoch });
