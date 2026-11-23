import { documentKeyCodec, type DocumentKey, type OpenFence } from "../src/document-key.ts";

type FixtureRef = { readonly session?: string; readonly openId: string };

/** Synthetic SDK identity for test documents. */
export const fixtureDocumentKey = (fixture: string | FixtureRef): DocumentKey =>
  documentKeyCodec.decode(
    typeof fixture === "string" ? fixture : `fixture:${fixture.session ?? ""}/${fixture.openId}`,
  );

export const fixtureFence = ({ session, openId }: FixtureRef): OpenFence => ({
  incarnationId: session ?? "test-revit",
  openId,
  keyEpoch: 0,
});
