import { expect, test } from "vite-plus/test";
import {
  documentReadingKey,
  feedDep,
  feedDepSchema,
  feedFactSchema,
  staleUnder,
  type FeedDep,
  type FeedFact,
} from "../../src/agent/feed.ts";
import { readWorks, statelessReadRequest, statelessReadResponse } from "../../src/agent/value.ts";
import { bindWork, workKey } from "../../src/agent/route-state.ts";
import { z } from "zod";
import { fixtureDocumentKey } from "./document-fixture.ts";

const document = fixtureDocumentKey("C:/Models/Deps.rvt");

test("each canonical dep has one spelling, and the wire refuses any other", () => {
  expect([
    feedDep.work("duct-systems/document:C:/Models/Deps.rvt"),
    feedDep.document(document),
    feedDep.receipts(document),
    feedDep.file("user", "Settings/fans.json"),
    feedDep.home("takeoffs"),
    feedDep.home("home-file:Catalogs"),
    feedDep.machine,
    feedDep.inventory,
    feedDep.shell,
  ]).toEqual([
    "work:duct-systems/document:C:/Models/Deps.rvt",
    `document:${document}`,
    `receipts:${document}`,
    "file:user/Settings/fans.json",
    "file:takeoffs/.",
    "file:home-file:Catalogs/.",
    "machine",
    "inventory",
    "shell",
  ]);
  // The marks' reading key is the document dep, so one fact serves both readers.
  expect(documentReadingKey(document)).toBe(feedDep.document(document));
  for (const bad of ["", "Machine", "settings.machine", "file:/abs", "file:a b/x", "work:", "x:y"])
    expect(feedDepSchema.safeParse(bad).success, bad).toBe(false);
  expect(() => feedDep.file("../up", "x")).toThrow();
  expect(() => feedDep.file("user", "")).toThrow();
});

test("a settings dep is per owner file, except the firm tier, which is one directory", () => {
  expect(feedDep.settings("user", "fans")).toBe("file:user/Settings/fans.json");
  expect(feedDep.settings("project", "fans")).toBe("file:project/Settings/fans.json");
  expect(feedDep.settings("firm", "fans")).toBe(feedDep.settings("firm", "ducts"));
  expect(feedDep.settings("firm", "fans")).toBe("file:firm/Settings");
});

test("a held read is stale only under a later fact naming a dep it holds", () => {
  const held = { seq: 10, deps: [feedDep.document(document), feedDep.machine] };
  const fact = (seq: number, event: FeedFact["event"]): FeedFact =>
    feedFactSchema.parse({ seq, event });
  const reading = (dep: FeedDep) => ({ kind: "reading" as const, key: dep, dep });
  expect(staleUnder(held, fact(11, reading(feedDep.machine)))).toBe(true);
  expect(staleUnder(held, fact(10, reading(feedDep.machine))), "not after held.seq").toBe(false);
  expect(staleUnder(held, fact(12, reading(feedDep.shell))), "a dep it does not hold").toBe(false);
  expect(
    feedFactSchema.safeParse({ seq: 12, event: { kind: "reading", key: "family:x" } }).success,
    "every invalidating fact names its dep",
  ).toBe(false);
});

test("the stateless read door takes {read, args} and answers a typed RanOn, seq and deps", () => {
  expect(statelessReadRequest.parse({ read: "work.timeline", args: { works: [] } })).toEqual({
    read: "work.timeline",
    args: { works: [] },
  });
  expect(statelessReadRequest.safeParse({ read: "", args: null }).success).toBe(false);
  expect(statelessReadRequest.safeParse({ read: "x", args: 1, subscription: "s" }).success).toBe(
    false,
  );
  const response = statelessReadResponse(z.number());
  const answer = {
    value: 3,
    seq: 41,
    deps: [feedDep.machine],
    ranOn: { kind: "live", capturing: false },
    evaluation: "abc",
  };
  expect(response.parse(answer)).toEqual(answer);
  expect(response.safeParse({ ...answer, ranOn: { kind: "elsewhere" } }).success).toBe(false);
  expect(response.safeParse({ ...answer, deps: ["settings.machine"] }).success).toBe(false);
  expect(response.safeParse({ ...answer, value: "3" }).success).toBe(false);
});

test("a reader recovers every Work binding a read took from its work deps alone", () => {
  // Mutant: invert only document keys (parseWorkKey) and drop host and workspace Works.
  const works = [
    bindWork("fans", fixtureDocumentKey("C:/Models/A.rvt")),
    bindWork("settings", null),
    bindWork("duct-systems", null, "one"),
  ];
  const deps = [
    ...works.map((work) => feedDep.work(workKey(work))),
    feedDep.shell,
    feedDep.capture("kept"),
  ];
  expect(readWorks(deps)).toEqual(works);
});
