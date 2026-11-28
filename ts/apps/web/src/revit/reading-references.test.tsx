// @vitest-environment jsdom
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { cleanup, render } from "@testing-library/react";
import { Schema } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { nativeEffectSchemas } from "@pe/host-contracts/native-effect";
import { prepareElements } from "@pe/web-kernel/revit/element-target";
import { NativeReadingReferences } from "./reading-references";

vi.mock("@pe/web-kernel/revit/element-target", async (actual) => {
  const real = await actual<typeof import("@pe/web-kernel/revit/element-target")>();
  return { ...real, prepareElements: vi.fn(real.prepareElements) };
});
afterEach(cleanup);

const documentKey = "project:file:c:/models/office.rvt";
const handle = (key: string, elementId: number) => ({
  kind: "Element",
  documentKey: key,
  elementId,
  uniqueId: `uid-${elementId}`,
  label: `Duct ${elementId}`,
});

test("a handle from a resolved reference is accepted; one from another document is refused", () => {
  // The generated strict decoder is the contract: the resolve result names the document its handles speak.
  const data = Schema.decodeUnknownSync(nativeEffectSchemas["revit.resolve.references"].response)({
    documentKey,
    referenceText: "duct",
    candidateCount: 2,
    candidates: [
      {
        handle: handle(documentKey, 42),
        label: "Duct 42",
        score: 1,
        provenance: [],
        relatedHandles: [],
      },
      {
        handle: handle("project:file:c:/models/other.rvt", 43),
        label: "Duct 43",
        score: 0.5,
        provenance: [],
        relatedHandles: [],
      },
    ],
    issues: [],
  });
  // The native reply confirmed this exact lifetime: the resolve result's key at one fence.
  const document = {
    key: fixtureDocumentKey(documentKey),
    fence: fixtureFence({ openId: "open-1" }),
  };
  render(
    <NativeReadingReferences
      result={{
        ok: true,
        kind: "op",
        key: "op:revit.resolve.references",
        target: {
          session: "dev",
          nativeObservation: { source: "native", requestId: "req-1", document },
        },
        result: data,
      }}
    />,
  );
  const prepared = vi.mocked(prepareElements).mock.results.map((result) => result.value);
  expect(prepared.map((value) => (value.kind === "refused" ? value.code : value.kind))).toEqual([
    "ready",
    "HandleDocumentUnverified",
  ]);
});
