import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { pageChoiceSchema, resolveCallTarget } from "@pe/agent-contracts";
import { bridgeFrameSchema, type BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { decodeInventoryState } from "../src/bridge.ts";
import { sessionView } from "./effect-test.ts";

test.each([
  "Chadds_detached.rvt",
  "",
  null,
  "C:/Jobs/Chadds.rvt",
  "12345678-abcd-1234-abcd-123456789abc",
])("native inventory decodes %s without losing its bindable lifetime", (address) => {
  const key = fixtureDocumentKey("project:unsaved:detached-draft");
  const fence = fixtureFence({ openId: "detached" });
  const state: BridgeStateSnapshot = {
    activeDocumentCloudModelGuid: null,
    activeDocumentCloudModelUrn: null,
    activeDocumentCloudProjectGuid: null,
    activeDocumentIsFamilyDocument: false,
    activeDocumentIsModelInCloud: false,
    activeDocumentIsWorkshared: false,
    activeDocumentKey: null,
    activeDocumentObservedAtUnixMs: 1,
    activeDocumentPath: address,
    activeDocumentTitle: "Chadds",
    documentIdentity: null,
    hasActiveDocument: true,
    revitVersion: "2025",
    runtimeAssemblies: [],
    runtimeFramework: "test",
    sharedParametersFilename: null,
    openDocuments: [
      {
        openId: "detached",
        key,
        fence,
        title: "Chadds",
        address,
        isFamilyDocument: false,
        isActive: true,
        projectHome: null,
      },
    ],
  };
  const row = decodeInventoryState(state).openDocuments[0]!;
  expect(row.address).toBe(address?.includes(":/") || address?.includes("abcd") ? address : null);
  const choice = pageChoiceSchema.parse({
    kind: "pinned",
    key,
  });
  expect(choice.kind).toBe("pinned");
  expect(
    resolveCallTarget(
      {
        needs: "document",
        target: { kind: "document", key },
      },
      [],
      {
        kind: "ready",
        sessions: {
          S: {
            kind: "ready",
            values: [
              { key, openId: row.openId, address: null, kind: "project", fence: row.fence ?? null },
            ],
          },
        },
      },
    ),
  ).toEqual({
    kind: "resolved",
    target: { kind: "document", key, fence, ref: { session: "S", openId: "detached" } },
  });
});

test("one SDK state-sync frame carries the re-keyed roster and its Save As lineage", () => {
  const fromKey = "project:file:c:/local-a.rvt";
  const toKey = "project:file:c:/local-b.rvt";
  const fromFence = { incarnationId: "instance-a", openId: "open-a", keyEpoch: 0 };
  const toFence = { ...fromFence, keyEpoch: 1 };
  const held = sessionView({
    connected: true,
    sessionId: "attachment",
    state: {
      openDocuments: [{ openId: toFence.openId, key: toKey, fence: toFence }],
      documentLineage: [
        {
          lineageId: "save-1",
          seq: 1,
          incarnationId: toFence.incarnationId,
          kind: "save-as",
          fromKey,
          toKey,
          fromFence,
          toFence,
        },
      ],
    },
  });
  const frame = Schema.decodeUnknownSync(bridgeFrameSchema)({
    kind: "StateSync",
    stateSync: { state: held.state },
  });
  const state = frame.stateSync?.state;
  const [row] = state?.openDocuments ?? [];
  const [event] = state?.documentLineage ?? [];
  if (!row?.fence || !event?.fromFence || !event.toFence)
    throw Error("The SDK frame did not disclose a complete Save As");
  const tuple = ({ incarnationId, openId, keyEpoch }: typeof fromFence) => [
    incarnationId,
    openId,
    keyEpoch,
  ];
  const observed = JSON.stringify([
    row.key,
    tuple(row.fence),
    [event.kind, event.fromKey, event.toKey, tuple(event.fromFence), tuple(event.toFence)],
  ])
    .replaceAll("[", "<<")
    .replaceAll("]", ">>");
  const trace = readFileSync(
    new URL("../../../tools/kernel-tla/models/TraceDocumentIdentityConsumer.tla", import.meta.url),
    "utf8",
  );
  expect(trace.replace(/\s+/g, "")).toContain(`WireIngest==${observed}`);
});
