import { expect, expectTypeOf, test } from "vite-plus/test";
import {
  decodeDocumentKeyFromUrl,
  documentActTargetSchema,
  documentKeyCodec,
  documentKeySchema,
  documentLineageEventSchema,
  encodeDocumentKeyForUrl,
  liveDocumentSchema,
  sameDocumentKey,
  type DocumentKey,
} from "./index.ts";

test("the wire codec preserves an opaque key exactly", () => {
  const wire = " future:Kind/Model%2F ";
  const key = documentKeyCodec.decode(wire);
  expectTypeOf(key).toEqualTypeOf<DocumentKey>();
  expectTypeOf<string>().not.toExtend<DocumentKey>();
  expect(documentKeyCodec.encode(key)).toBe(wire);
  expect(documentKeySchema.safeParse("").success).toBe(false);
  expect(documentKeySchema.safeParse({ openId: "open-1" }).success).toBe(false);
});

test("a single URL component carries the entire key, including literal escapes", () => {
  const wire = "project:file:c:/mødel/a + b%2F?x&y#z.rvt";
  const key = documentKeyCodec.decode(wire);
  const component = encodeDocumentKeyForUrl(key);
  expect(component).toBe(encodeURIComponent(wire));
  expect(decodeDocumentKeyFromUrl(component)).toBe(key);
  const url = new URL(`https://example.test/?target=${component}`);
  expect([...url.searchParams]).toEqual([["target", wire]]);
  expect(decodeDocumentKeyFromUrl("%C0")).toBeNull();
  expect(decodeDocumentKeyFromUrl("")).toBeNull();
});

test("key equality compares only the exact string", () => {
  const key = documentKeyCodec.decode("project:file:c:/models/local-a.rvt");
  const variants = [
    "project:file:c:/models/local-b.rvt",
    "project:file:c:/Models/local-a.rvt",
    "project:file:c:\\models\\local-a.rvt",
  ];
  expect(sameDocumentKey(key, documentKeyCodec.decode(key))).toBe(true);
  for (const variant of variants) {
    expect(sameDocumentKey(key, documentKeyCodec.decode(variant))).toBe(false);
  }
});

test("act targets require the full fence and copy it on decode", () => {
  const key = "project:unsaved:draft-1";
  const fence = { incarnationId: "instance-1", openId: "open-1", keyEpoch: 0 };
  const target = documentActTargetSchema.parse({ key, fence });
  fence.keyEpoch = 1;
  expect(target).toEqual({ key, fence: { ...fence, keyEpoch: 0 } });
  expect(documentActTargetSchema.safeParse({ key }).success).toBe(false);
  expect(
    documentActTargetSchema.safeParse({ key, fence: { ...fence, keyEpoch: -1 } }).success,
  ).toBe(false);
});

test("roster and lineage decode an unsaved key and its first Save As", () => {
  const key = "project:unsaved:draft-1";
  const fence = { incarnationId: "instance-1", openId: "open-1", keyEpoch: 0 };
  const rosterRow = {
    key,
    fence,
    kind: "project",
    persistence: "unsaved",
    title: "Project1",
    path: null,
    centralPath: null,
    window: "windowed",
    isActive: true,
    source: key,
    stamp: { saves: 0, isModified: true },
    hosts: [],
    changeRevision: 0,
  };
  expect(liveDocumentSchema.parse(rosterRow)).toEqual(rosterRow);

  const event = {
    lineageId: "lineage-1",
    seq: 1,
    incarnationId: fence.incarnationId,
    kind: "save-as",
    fromKey: key,
    toKey: "project:file:c:/models/local-a.rvt",
    fromFence: fence,
    toFence: { ...fence, keyEpoch: 1 },
  };
  expect(documentLineageEventSchema.parse(event)).toEqual(event);
  expect(documentLineageEventSchema.parse({ ...event, toFence: null }).toFence).toBeNull();
});
