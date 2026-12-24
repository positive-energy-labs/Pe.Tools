import { shellActivity } from "@pe/host-contracts/agent";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readGoogleChatRows, storeGoogleChat } from "../src/google-chat.ts";

const fromMs = 1_798_083_000_000;
const row = shellActivity.data.shape.rows.element;

test("stored Chat messages come back as who spoke where, and a repeat sync adds nothing", ({
  onTestFinished,
}) => {
  const path = join(mkdtempSync(join(tmpdir(), "pe-chat-")), "pe.db");
  const db = sharedPeDb(path);
  onTestFinished(() => closeSharedPeDb(path));
  expect(readGoogleChatRows(db.db, fromMs, fromMs + 10_000)).toEqual({ coverage: null, rows: [] });
  const snapshot = {
    self: "1",
    conversations: [
      { id: "space/AAA", name: "Project A", truncated: false },
      { id: "dm/BBB", name: null, truncated: false },
    ],
    people: [{ id: "2", name: "Coworker" }],
    messages: [
      { id: "m1", conversation: "space/AAA", topic: "m1", by: "2", at: fromMs + 1000 },
      { id: "m2", conversation: "space/AAA", topic: "m1", by: "1", at: fromMs + 2000 },
      { id: "m3", conversation: "dm/BBB", topic: "m3", by: "3", at: fromMs + 3000 },
      { id: "m4", conversation: "dm/BBB", topic: "m4", by: "1", at: fromMs + 10_000 },
    ],
  };
  storeGoogleChat(db, snapshot, fromMs, fromMs + 20_000);
  storeGoogleChat(db, snapshot, fromMs, fromMs + 30_000);
  const { coverage, rows } = readGoogleChatRows(db.db, fromMs, fromMs + 10_000);
  expect(coverage).toEqual({ syncedMs: fromMs + 30_000, fromMs });
  for (const each of rows) row.parse(each);
  expect(rows.toSorted((a, b) => a.at - b.at)).toEqual([
    {
      source: "chat",
      at: fromMs + 1000,
      id: "space/AAA/m1",
      conversation: { id: "space/AAA", kind: "space", name: "Project A" },
      topic: "m1",
      by: { name: "Coworker", self: false },
    },
    {
      source: "chat",
      at: fromMs + 2000,
      id: "space/AAA/m2",
      conversation: { id: "space/AAA", kind: "space", name: "Project A" },
      topic: "m1",
      by: { name: null, self: true },
    },
    {
      source: "chat",
      at: fromMs + 3000,
      id: "dm/BBB/m3",
      conversation: { id: "dm/BBB", kind: "dm", name: null },
      topic: "m3",
      by: { name: null, self: false },
    },
  ]);
});
