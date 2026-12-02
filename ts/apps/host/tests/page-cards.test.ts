import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import {
  actionReceiptSchema,
  persistedActionReceiptSchema,
  persistedReceiptSchema,
  type ReadingRequest,
} from "@pe/agent-contracts";
import {
  CallRef,
  ItemRef,
  LaneId,
  SessionRef,
  type PageCard,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { resourceResponse } from "@pe/runtime/resource-stream";
import { observeEngine } from "../src/engine/host.ts";
import type { SessionEnginePort } from "../src/engine/background.ts";
import { observePageCards, pageCardOf } from "../src/page-cards.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { settle } from "./effect-test.ts";

const sha = "a".repeat(64);
const input = { kind: "page", slug: "field-card", title: "Field card", html: "<!doctype html>" };
// Codex binds a call to its turn, Claude to its tool use; either way the row carries the run.
const codex = {
  kind: "pea",
  context: "c",
  thread: "t-codex",
  run: { thread: "t-codex", turn: "run-1" },
};
const claude = {
  kind: "pea",
  context: "c",
  thread: "t-claude",
  run: { thread: "t-claude", turn: "run-1" },
};
const row = (fields: object) =>
  actionReceiptSchema.parse({
    id: "row-1",
    key: "page.publish",
    caller: codex,
    startedAt: "2026-12-01T12:00:00Z",
    basis: null,
    target: { kind: "host" },
    input,
    steps: [],
    prepared: { state: "unprepared" },
    recovery: [],
    retirements: "none",
    state: "running",
    ...fields,
  });
const ready = { prepared: { state: "ready", value: null } };

test.each([
  ["running", {}, { state: "publishing" }],
  [
    "succeeded",
    {
      ...ready,
      state: "succeeded",
      result: {
        key: "page:@pages/field-card",
        capture: { sha256: sha, width: 1000, height: 700, data: "x" },
      },
    },
    { state: "published", capture: { sha256: sha, width: 1000, height: 700 } },
  ],
  [
    "a check refusal",
    {
      state: "failed",
      error: "Invalid inline JavaScript",
      status: 422,
      refusal: { kind: "domain", code: "page.check", message: "m" },
    },
    { state: "refused", phase: "check", detail: "Invalid inline JavaScript" },
  ],
  [
    "a preview refusal",
    {
      state: "failed",
      error: "Page capture failed: boom",
      status: 422,
      refusal: { kind: "domain", code: "page.capture", message: "m" },
    },
    { state: "refused", phase: "capture", detail: "Page capture failed: boom" },
  ],
  [
    "a stale file at dispatch",
    {
      ...ready,
      state: "failed",
      error: "changed",
      status: 409,
      notDispatched: true,
      refusal: { kind: "stale", consumed: [] },
    },
    { state: "conflict", detail: "changed" },
  ],
  [
    "the write's compare-and-swap",
    { ...ready, state: "failed", error: "Page changed after submission", status: 409 },
    { state: "conflict", detail: "Page changed after submission" },
  ],
  [
    "a save the journal saw fail",
    { ...ready, state: "failed", error: "EACCES", status: 500 },
    { state: "failed", detail: "EACCES" },
  ],
  [
    "an interrupted preparation",
    { state: "failed", error: "Preparation did not finish", status: 409, notDispatched: true },
    { state: "refused", detail: "Preparation did not finish" },
  ],
  [
    "a stop before the save",
    { state: "cancelled", error: "Stopped", status: 499, notDispatched: true },
    { state: "stopped" },
  ],
  [
    "an unknown write",
    { ...ready, state: "unknown", error: "no proven outcome", status: 503 },
    { state: "uncertain", detail: "no proven outcome" },
  ],
  [
    "an incomplete write",
    { ...ready, state: "incomplete", error: "partial", status: 500, result: null },
    { state: "uncertain", detail: "partial" },
  ],
])("%s says only what its journal row proves", (_name, fields, outcome) => {
  expect(pageCardOf(row(fields))?.outcome).toEqual(outcome);
});

test("a card comes only from a Page publish Pea made inside a run, from either provider", () => {
  expect(pageCardOf(row({ caller: codex }))?.run).toEqual({ thread: "t-codex", turn: "run-1" });
  expect(pageCardOf(row({ caller: claude }))?.run).toEqual({ thread: "t-claude", turn: "run-1" });
  expect(pageCardOf(row({ caller: { ...codex, run: undefined } }))).toBeUndefined();
  expect(pageCardOf(row({ caller: { kind: "human", via: "local" } }))).toBeUndefined();
  expect(pageCardOf(row({ key: "page.export" }))).toBeUndefined();
});

const session = SessionRef.make("t-codex");
const source = SessionRef.make("t-source");
const run = (turn: string, thread = session) => ({ thread, turn });
const tool = (ref: string, turn: string, name: string, thread = session) => ({
  kind: "tool" as const,
  ref: ItemRef.make(ref),
  run: run(turn, thread),
  call: CallRef.make(ref),
  name,
  title: name,
  phase: "done" as const,
});
const view = (phase: "running" | "completed"): SessionView => ({
  ref: session,
  title: "Pages",
  lineage: { root: session },
  model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "fixture" },
  runs: [{ ref: run("run-1"), phase }],
  delivery: phase === "running" ? { busy: true, run: run("run-1") } : { busy: false },
  items: [
    // A row a fork inherited keeps its source run.
    tool("inherited", "source-run", "pea.pe_do", source),
    // The engine withheld this call's output: the card does not need it.
    tool("publish", "run-1", "pea.pe_do"),
    tool("other", "run-1", "mcp__unrelated__pe_do"),
  ],
  children: [],
  background: [],
});
const card = (
  id: string,
  turn: string,
  outcome: PageCard["outcome"],
  thread = session,
): PageCard => ({
  id,
  run: run(turn, thread),
  slug: "field-card",
  title: "Field card",
  outcome,
});
const published = {
  state: "published",
  capture: { sha256: sha, width: 1, height: 1 },
} as const;

test("the transcript carries its runs' cards live, and an open one reads unconfirmed once its turn ends", async () => {
  const request = { kind: "agent-session", session } satisfies ReadingRequest;
  const url = new URL("http://host/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  let emitView!: (view: SessionView) => void;
  let emitCards!: (cards: readonly PageCard[]) => void;
  const observeSession: SessionEnginePort["observeSession"] = (_ref, emit) => {
    emitView = (snapshot) => emit({ snapshot });
    return () => {};
  };
  const idle = () => () => {};
  const engine = { observeSession, observeRoster: idle, observeLanes: idle, observeCommands: idle };
  const stream = resourceResponse(
    new Request(url),
    (request, publish) =>
      observeEngine(engine, request, publish, (listener) => {
        emitCards = listener;
        return () => {};
      }) ?? (() => {}),
  ).body!.getReader();
  const read = async () => {
    const next = await stream.read();
    const frame: unknown = JSON.parse(new TextDecoder().decode(next.value).split("data: ")[1]!);
    return frame;
  };
  try {
    // Two publishes in one turn, a fork's inherited one, and one from a run this chat never shows.
    emitCards([
      card("first", "run-1", { state: "publishing" }),
      card("second", "run-1", published),
      card("forked", "source-run", published, source),
      card("elsewhere", "run-9", published),
    ]);
    emitView(view("running"));
    expect(await read()).toMatchObject({
      kind: "snapshot",
      value: {
        pages: [
          { id: "first", outcome: { state: "publishing" } },
          { id: "second", outcome: { state: "published" } },
          { id: "forked", outcome: { state: "published" } },
        ],
      },
    });
    emitView(view("completed"));
    expect(await read()).toMatchObject({ kind: "snapshot" });
    emitCards([
      card("first", "run-1", { state: "publishing" }),
      card("second", "run-1", published),
    ]);
    expect(await read()).toMatchObject({
      kind: "event",
      value: {
        kind: "pages",
        pages: [
          { id: "first", outcome: { state: "unconfirmed" } },
          { id: "second", outcome: { state: "published" } },
        ],
      },
    });
  } finally {
    await stream.cancel();
  }
});

test("after a restart the journal on disk gives each open publish its true reading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-page-cards-"));
  const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const lines = [JSON.stringify({ version: 8 })];
  const rows = [
    // The host stopped while this one was still checking or capturing.
    { id: "capturing", state: "running", prepared: { state: "unprepared" }, steps: [] },
    // And this one inside its write.
    {
      id: "saving",
      state: "running",
      prepared: { state: "ready", value: null },
      steps: [{ id: "s1", key: "page.publish", kind: "publication", input: {}, state: "running" }],
    },
  ];
  rows.forEach((fields, index) => {
    const value = persistedActionReceiptSchema.parse({
      key: "page.publish",
      caller: codex,
      startedAt: `2026-12-01T12:00:0${index}Z`,
      basis: null,
      target: { kind: "host" },
      input,
      recovery: [],
      retirements: "none",
      ...fields,
    });
    lines.push(
      JSON.stringify({ mapping: [JSON.stringify(["action", value.id]), uuid(index * 3 + 1)] }),
      JSON.stringify({
        mapping: [JSON.stringify(["action-request", value.id]), uuid(index * 3 + 2)],
      }),
      JSON.stringify({
        receipt: persistedReceiptSchema.parse({
          schema: 1,
          id: uuid(index * 3 + 3),
          revision: 1,
          at: value.startedAt,
          stamp: null,
          join: { actionId: uuid(index * 3 + 1), requestId: uuid(index * 3 + 2) },
          body: { kind: "action", value },
        }),
      }),
    );
  });
  await writeFile(join(dir, "partition-operations.json"), lines.join("\n") + "\n");
  const host = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), host)),
    ActionJournalService,
  );
  const cards = await new Promise<readonly PageCard[]>((resolve) => {
    const release = observePageCards(journal)((next) => {
      if (next.length === 2) {
        release();
        resolve(next);
      }
    });
  });
  expect(cards.map(({ id, outcome }) => [id, outcome.state])).toEqual([
    ["capturing", "refused"],
    ["saving", "uncertain"],
  ]);
  await settle(Scope.close(host, Exit.void));
});
