import { shellTimelineSchema } from "@pe/host-contracts/agent";
import { openPeDb } from "@pe/host-internal/sqlite";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { HostFacts } from "../src/host-facts.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { importSyncSpool } from "../src/sync-handoff.ts";
import { bootSpaceHost } from "./space-host.ts";
import { basis, fresh, lifetime, spool } from "./sync-spool-fixtures.ts";

test("Timeline remembers each observed opening without claiming a vanished Revit session closed its model", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "pe-document-lifecycle-"));
  const doc = "doc:two-copies";
  const first = { incarnationId: "first", openId: "a", keyEpoch: 0 };
  const second = { incarnationId: "second", openId: "b", keyEpoch: 0 };
  const boot = (sessions: boolean) =>
    bootSpaceHost({
      stateRoot,
      doc,
      fence: first,
      sessions,
      ...(sessions && { copy: { sessionId: "second-session", fence: second } }),
      reply: () => null,
    });
  const observed = async (host: Awaited<ReturnType<typeof boot>>) => {
    const human = mintContext({ kind: "human", via: "local" });
    try {
      const response = await host.http(
        "/pe/reads/value",
        { read: "shell.timeline", args: { document: doc } },
        human,
      );
      expect(response.status, response.text).toBe(200);
      return shellTimelineSchema
        .parse(response.json.value)
        .events.filter((e) => e.kind === "document-opened" || e.kind === "document-closed")
        .map(({ kind, source, at }) => ({ kind, lifetime: source.id, at }));
    } finally {
      retireContext(human);
    }
  };
  const live = await boot(true);
  let before: Awaited<ReturnType<typeof observed>>;
  try {
    expect(await live.openings()).toEqual(["a", "b"]);
    await live.rosterChanged();
    before = await observed(live);
    // The harness publishes only the first session on reconnect. No document close occurred.
    await live.connectRevit();
    expect(await live.openings()).toEqual(["a"]);
  } finally {
    await live.close();
  }
  const offline = await boot(false);
  try {
    expect(await offline.openings()).toEqual([]);
    const after = await observed(offline);
    expect(after.map((event) => event.kind)).toEqual(["document-opened", "document-opened"]);
    expect(new Set(after.map((event) => event.lifetime)).size).toBe(2);
    expect(after).toEqual(before);
  } finally {
    await offline.close();
  }
  const reconnected = await boot(true);
  try {
    expect(await reconnected.openings()).toEqual(["a", "b"]);
    await reconnected.rosterChanged();
    expect(await observed(reconnected)).toEqual(before);
  } finally {
    await reconnected.close();
  }
});

test("a new document key on the same opening is one move, even after a repeated snapshot", async () => {
  const original = "doc:before";
  const model = {
    stateRoot: await mkdtemp(join(tmpdir(), "pe-document-move-")),
    doc: original,
    fence: { incarnationId: "session", openId: "opening", keyEpoch: 0 },
    sessions: true,
    reply: () => null,
  };
  const host = await bootSpaceHost(model);
  const human = mintContext({ kind: "human", via: "local" });
  try {
    model.doc = "doc:after";
    model.fence = { ...model.fence, keyEpoch: 1 };
    await host.rosterChanged();
    await host.rosterChanged();
    expect(await host.openings()).toEqual(["opening"]);
    // Roster delivery precedes the asynchronous commit to the fact stream.
    await expect
      .poll(async () => {
        const response = await host.http(
          "/pe/reads/value",
          { read: "shell.timeline", args: { document: original } },
          human,
        );
        expect(response.status, response.text).toBe(200);
        return shellTimelineSchema
          .parse(response.json.value)
          .events.filter((event) => event.kind === "document-moved");
      })
      .toMatchObject([
        {
          source: { id: JSON.stringify(["session", "opening"]) },
          target: { kind: "document", document: model.doc },
        },
      ]);
  } finally {
    retireContext(human);
    await host.close();
  }
});

test("delayed synchronization retains the Revit occurrence identity and time in the fact stream", async () => {
  const { root, spoolRoot } = fresh();
  const at = "2026-12-16T10:05:00.000Z";
  const id = spool(spoolRoot, { at, after: basis(5), status: "failed" });
  await lifetime(root, importSyncSpool(spoolRoot));
  const db = openPeDb(join(root, "pe.db"));
  const facts = new HostFacts(() => db, Date.now);
  try {
    expect(facts.read(0).entries).toMatchObject([{ at, event: { kind: "document-sync", id } }]);
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
