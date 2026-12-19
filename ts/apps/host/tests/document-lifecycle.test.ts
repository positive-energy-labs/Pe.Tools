import { shellTimelineSchema } from "@pe/host-contracts/agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";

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
});
