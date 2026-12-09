import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import {
  documentKeyCodec,
  readDocumentMention,
  resolveDocumentAct,
  resolveDocumentKey,
  type DocumentKey,
  type DocumentResolution,
  type LiveDocument,
  type OpenFence,
} from "./index.ts";
import { machineFixture } from "../../tests/agent/machine-fixture.ts";

const keyA = documentKeyCodec.decode("project:file:c:/local-a.rvt");
const keyB = documentKeyCodec.decode("project:file:c:/local-b.rvt");
const fenceA = { incarnationId: "instance-a", openId: "open-a", keyEpoch: 0 };
const fenceB = { incarnationId: "instance-b", openId: "open-b", keyEpoch: 0 };
const afterSaveAs = { ...fenceA, keyEpoch: 1 };

const local = (key: DocumentKey, fence: OpenFence, path: string): LiveDocument => ({
  key,
  fence,
  path,
  kind: "project",
  persistence: "local-workshared",
  title: "Project",
  centralPath: "c:/central.rvt",
  window: "windowed",
  isActive: true,
  source: key,
  stamp: { saves: 0, isModified: false },
  hosts: [],
  changeRevision: 0,
});
const localA = local(keyA, fenceA, "c:/local-a.rvt");
const localB = local(keyB, fenceB, "c:/local-b.rvt");
const saved = local(keyB, afterSaveAs, "c:/local-b.rvt");
const duplicate = { ...localA, fence: fenceB };
const reopened = { ...localA, fence: { ...fenceA, openId: "open-b" } };
const restarted = { ...localA, fence: { ...fenceA, incarnationId: "instance-b" } };

const dispatches = [
  ["unique local with same central", keyA, fenceA, [localA, localB], "resolved"],
  ["same key in two Revits", keyA, fenceA, [localA, duplicate], "ambiguous"],
  ["Save As leaves the old key closed", keyA, fenceA, [saved], "document-closed"],
  ["Save As refuses the old epoch at the new key", keyB, fenceA, [saved], "stale-fence"],
  ["Save As accepts the new epoch", keyB, afterSaveAs, [saved], "resolved"],
  ["reopen refuses the old open ID", keyA, fenceA, [reopened], "stale-fence"],
  ["restart refuses the old incarnation", keyA, fenceA, [restarted], "stale-fence"],
] as const satisfies ReadonlyArray<
  readonly [string, DocumentKey, OpenFence, readonly LiveDocument[], DocumentResolution["kind"]]
>;

test.each(dispatches)("%s", (_, key, fence, roster, expected) => {
  expect(resolveDocumentAct({ key, fence }, roster).kind).toBe(expected);
});

test("a read can resolve a reopened document by key alone", () => {
  expect(resolveDocumentKey(keyA, [reopened])).toEqual({ kind: "resolved", document: reopened });
  expect(resolveDocumentKey(keyA, [localA, duplicate])).toEqual({ kind: "ambiguous" });
});

test("reading a document mention refuses a key open in two Revits", () => {
  const catalog = {
    machine: machineFixture(
      [localA, duplicate].map(({ key, fence, path, title }, index) => ({
        session: `revit-${index}`,
        documents: [
          {
            key,
            fence,
            openId: fence.openId,
            title,
            address: path,
            isFamilyDocument: false,
            isActive: true,
          },
        ],
      })),
    ),
  };
  expect(readDocumentMention(catalog, keyA)).toEqual({ kind: "ambiguous" });
});

test("a sent mention follows Save As and ignores detach provenance", () => {
  const detached = documentKeyCodec.decode("project:unsaved:detached");
  const move = {
    lineageId: "saved",
    seq: 1,
    incarnationId: fenceA.incarnationId,
    kind: "save-as" as const,
    fromKey: keyA,
    toKey: keyB,
    fromFence: fenceA,
    toFence: afterSaveAs,
  };
  const catalog = {
    machine: machineFixture([
      {
        session: "attachment",
        documents: [
          {
            key: keyB,
            openId: fenceA.openId,
            fence: afterSaveAs,
            title: "Saved",
            address: saved.path,
            isFamilyDocument: false,
            isActive: true,
          },
        ],
        lineage: [
          {
            ...move,
            lineageId: "detached",
            seq: 2,
            kind: "detach",
            fromKey: keyB,
            toKey: detached,
          },
          move,
          move,
        ],
      },
    ]),
  };
  const sent = Object.freeze({ key: keyA });
  expect(readDocumentMention(catalog, sent.key)).toMatchObject({ kind: "document", key: keyB });
  expect(sent.key).toBe(keyA);
});

type TraceValue = string | number | readonly TraceValue[];
const tla = (value: TraceValue): string =>
  typeof value === "object" ? `<<${value.map(tla).join(", ")}>>` : JSON.stringify(value);
const fenceTuple = ({ incarnationId, openId, keyEpoch }: OpenFence) => [
  incarnationId,
  openId,
  keyEpoch,
];

test("the TLC dispatch witness matches the TypeScript decisions and inputs", () => {
  const trace = readFileSync(
    new URL(
      "../../../../tools/kernel-tla/models/TraceDocumentIdentityConsumer.tla",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const observed = dispatches.map(([, key, fence, roster]) =>
    tla([
      key,
      fenceTuple(fence),
      roster.map((row) => [row.key, fenceTuple(row.fence)]),
      resolveDocumentAct({ key, fence }, roster).kind,
    ]),
  );
  expect(trace).toContain(`Dispatches == <<\n  ${observed.join(",\n  ")}\n>>`);
});
