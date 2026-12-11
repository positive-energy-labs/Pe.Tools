/** One document binding: every reader gets the same opening of a key, or the same reason for none. */
import { documentKeySchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { documentsOf, type SessionDocuments } from "./documents";

const model = documentKeySchema.parse("model-a");
const other = documentKeySchema.parse("model-b");
const fence = (openId: string) => ({ incarnationId: "revit-1", openId, keyEpoch: 0 });
const open = (key: string, openId: string, extra: { family?: boolean; front?: boolean } = {}) => ({
  key,
  fence: fence(openId),
  title: `${key}.rvt`,
  isFamilyDocument: extra.family ?? false,
  isActive: extra.front ?? false,
});
const session = (
  sessionId: string,
  openDocuments: SessionDocuments["openDocuments"],
  connected = true,
): SessionDocuments => ({
  connected,
  sessionId,
  revitVersion: "2026",
  sdkSessionId: null,
  processId: 41,
  openDocuments,
});

test("a key open once is bound to that exact opening", () => {
  const documents = documentsOf([session("s1", [open(model, "open-1", { front: true })])], true);
  expect(documents.opening(model)).toEqual({
    kind: "bound",
    document: {
      key: model,
      fence: fence("open-1"),
      title: "model-a.rvt",
      family: false,
      front: true,
      session: "s1",
    },
    act: { key: model, fence: fence("open-1") },
  });
  expect(documents.revits).toEqual([
    { id: "s1", year: "2026", title: "Revit 2026", label: "pid 41" },
  ]);
});

test("a reopened document is a new opening: the binding carries the new fence only", () => {
  const before = documentsOf([session("s1", [open(model, "open-1")])], true).opening(model);
  const after = documentsOf([session("s1", [open(model, "open-2")])], true).opening(model);
  expect(before).toMatchObject({ act: { fence: { openId: "open-1" } } });
  expect(after).toMatchObject({ act: { fence: { openId: "open-2" } } });
});

test("a key open in two Revits is ambiguous, never guessed", () => {
  const documents = documentsOf(
    [session("s1", [open(model, "open-1")]), session("s2", [open(model, "open-9")])],
    true,
  );
  expect(documents.opening(model)).toEqual({ kind: "ambiguous" });
  expect(documents.all).toHaveLength(2);
});

test("a key the read list does not name is closed; an unread list is still checking", () => {
  const sessions = [session("s1", [open(other, "open-1")])];
  expect(documentsOf(sessions, true).opening(model)).toEqual({ kind: "closed" });
  expect(documentsOf(sessions, false).opening(model)).toEqual({ kind: "checking" });
  expect(documentsOf(undefined, false).opening(model)).toEqual({ kind: "checking" });
  expect(documentsOf(sessions, true).opening(null)).toEqual({ kind: "none" });
});

test("a disconnected Revit contributes no document and no session", () => {
  const documents = documentsOf([session("gone", [open(model, "open-1")], false)], true);
  expect(documents.all).toEqual([]);
  expect(documents.revits).toEqual([]);
  expect(documents.opening(model)).toEqual({ kind: "closed" });
});

test("an opening the host has not fenced binds its document but names no act", () => {
  const unfenced = { ...open(model, "open-1"), fence: null };
  expect(documentsOf([session("s1", [unfenced])], true).opening(model)).toMatchObject({
    kind: "bound",
    act: null,
  });
});
