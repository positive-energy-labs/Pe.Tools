import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { ADMISSION_RESEND_HEADER } from "@pe/agent-contracts";
import { selectedAct } from "./effect-test.ts";
import { fixtureNative } from "./fixture-native.ts";
import { peDbFixture, snapshotPeDb, storedAction } from "./storage.ts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";

function memberWrite() {
  return {
    id: crypto.randomUUID(),
    key: "pod.member.write",
    target: { kind: "host" as const },
    input: { pod: "journal-proof", path: "settings/fixture.json", content: "{}" },
  };
}

test("E8 cold HTTP reentry keeps a running write and does not redispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-running-write-"));
  const native = await fixtureNative(dir, "retained-script-Succeeded", "retained-host-ops-catalog");
  const { target } = await native.connect();
  const admission = {
    id: "interrupted-script",
    key: "scripting.execute",
    target: { kind: "document" as const, ...selectedAct },
    input: { scriptContent: "WriteLine(1);" },
  };
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  native.onRequest(async (key) => {
    if (key === "scripting.execute") await hold;
  });
  const pending = native.actions()(admission);
  const coldDir = await mkdtemp(join(tmpdir(), "pe-cold-write-"));
  let cold: Awaited<ReturnType<typeof fixtureNative>> | undefined;
  try {
    await vi.waitFor(async () =>
      expect((await native.journal.list(undefined, admission.id))[0]).toMatchObject({
        state: "running",
        steps: expect.arrayContaining([
          expect.objectContaining({
            key: "scripting.execute",
            state: "running",
            dispatchedAt: expect.any(String),
          }),
        ]),
      }),
    );
    // A crash leaves whatever committed: a consistent copy of the database as it stands.
    snapshotPeDb(dir, join(coldDir, "pe.db"));
    expect(storedAction(coldDir, admission.id)?.body.value).toMatchObject({
      state: "running",
      steps: expect.arrayContaining([
        expect.objectContaining({
          key: "scripting.execute",
          state: "running",
          dispatchedAt: expect.any(String),
        }),
      ]),
    });
    cold = await fixtureNative(coldDir);
    const response = await cold.actions()(admission);
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    expect(await cold.journal.wait(admission.id)).toMatchObject({
      state: "unknown",
      steps: expect.arrayContaining([
        expect.objectContaining({
          key: "scripting.execute",
          state: "unknown",
          dispatchedAt: expect.any(String),
        }),
      ]),
    });
    expect(cold.calls).toEqual([]);
  } finally {
    release();
    await pending;
    await native.close();
    await cold?.close();
    await rm(coldDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * A `pe.db` lost behind its discard fence (`pe.db.epoch`): the fence still names the database that
 * was deleted, so the next open cannot say what already ran. `reset` is the operator's recovery.
 */
async function discard(dir: string, { reset }: { reset: boolean }) {
  peDbFixture(dir);
  closeSharedPeDb(join(dir, "pe.db"));
  for (const file of ["pe.db", "pe.db-wal", "pe.db-shm"]) await rm(join(dir, file), { force: true });
  if (reset) peDbFixture(dir).resetDiscardFence();
}

// The replay guard (MAP decision log 2026-11-12). A discarded journal knows nothing. Until an
// operator resets its fence, nothing new is admitted. After the reset, an admission re-sent to it
// (`ADMISSION_RESEND_HEADER`: an earlier send may have arrived) whose first send predates the reset
// may already have run: it is refused with the reason and never dispatched as a new action. Both
// hold across a restart because the fence and the reset time are durable.
test("E8 a re-sent admission that a discarded journal does not know is refused, and nothing dispatches", async () => {
  const admission = memberWrite();
  const resend = () =>
    new Request("http://host/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ADMISSION_RESEND_HEADER]: "2000-01-01T00:00:00.000Z",
      },
      body: JSON.stringify(admission),
    });
  const dir = await mkdtemp(join(tmpdir(), "pe-replay-journal-"));
  const intact = await mkdtemp(join(tmpdir(), "pe-replay-intact-"));
  await discard(dir, { reset: false });
  let cold: Awaited<ReturnType<typeof fixtureNative>> | undefined;
  try {
    for (const phase of ["fenced", "fenced after restart", "reset", "reset after restart"]) {
      if (phase === "reset") peDbFixture(dir).resetDiscardFence();
      cold = await fixtureNative(dir);
      const post = cold.actions();
      const refused = await post.request(resend());
      const said = await refused.text();
      expect(refused.status, `${phase}: ${said}`).toBe(409);
      expect(JSON.parse(said), phase).toMatchObject({
        error: { code: "journal.discarded", details: { notDispatched: true } },
      });
      expect(said, phase).toContain(admission.id);
      for (const sentAt of ["2000-01-01T00:00:00.000Z", "", "1", "not-a-time"]) {
        const request = resend();
        request.headers.set(ADMISSION_RESEND_HEADER, sentAt);
        const invalid = await post.request(request);
        expect(invalid.status, sentAt).toBe(409);
        expect(await invalid.json()).toMatchObject({
          error: { code: "journal.discarded", details: { notDispatched: true } },
        });
      }
      // While fenced, even a first send is refused: the journal cannot tell it from a replay.
      if (phase.startsWith("fenced"))
        expect((await post(memberWrite())).status, phase).toBe(409);
      expect(cold.calls, phase).toEqual([]);
      expect(await cold.journal.list(undefined, admission.id), phase).toEqual([]);
      await cold.close();
      cold = undefined;
    }
    // The guard reads the discard, not the re-send: a journal that kept its history (here, one
    // that never existed) admits the same re-sent bytes, because it knows it never ran them.
    cold = await fixtureNative(intact);
    const admitted = await cold.actions().request(resend());
    expect(admitted.status, await admitted.clone().text()).toBeLessThan(400);
  } finally {
    await cold?.close();
    await rm(dir, { recursive: true, force: true });
    await rm(intact, { recursive: true, force: true });
  }
});

test("E8 a new admission first sent after discard survives a lost first POST", async () => {
  const admission = memberWrite();
  const dir = await mkdtemp(join(tmpdir(), "pe-new-after-discard-"));
  await discard(dir, { reset: true });
  const cold = await fixtureNative(dir);
  try {
    await cold.journal.list();
    const sentAt = new Date(Date.now() + 1000).toISOString();
    const response = await cold.actions().request(
      new Request("http://host/actions", {
        method: "POST",
        headers: { "content-type": "application/json", [ADMISSION_RESEND_HEADER]: sentAt },
        body: JSON.stringify(admission),
      }),
    );
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    expect(await cold.journal.list(undefined, admission.id)).toHaveLength(1);
  } finally {
    await cold.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([10, 1])(
  "E8 a re-send %i minutes ahead of the host clock crosses the real actions door",
  async (minutes) => {
    const admission = memberWrite();
    const dir = await mkdtemp(join(tmpdir(), "pe-future-send-"));
    await discard(dir, { reset: true });
    const cold = await fixtureNative(dir);
    try {
      await cold.journal.list();
      const response = await cold.actions().request(
        new Request("http://host/actions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [ADMISSION_RESEND_HEADER]: new Date(Date.now() + minutes * 60_000).toISOString(),
          },
          body: JSON.stringify(admission),
        }),
      );
      if (minutes === 10) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: {
            code: "journal.future-send",
            message: expect.stringContaining("five minutes ahead of the host clock"),
            details: { notDispatched: true },
          },
        });
        expect(cold.calls).toEqual([]);
        expect(await cold.journal.list(undefined, admission.id)).toEqual([]);
      } else {
        expect(response.status, await response.clone().text()).toBeLessThan(400);
        expect(await cold.journal.list(undefined, admission.id)).toHaveLength(1);
      }
    } finally {
      await cold.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("E8 a re-send refuses when the journal's own discard time does not parse", async () => {
  const admission = memberWrite();
  const dir = await mkdtemp(join(tmpdir(), "pe-unparsed-discard-"));
  await discard(dir, { reset: true });
  peDbFixture(dir).raw.prepare("UPDATE kv SET value = 'x' WHERE ns = 'meta' AND key = 'discarded_at'").run();
  const cold = await fixtureNative(dir);
  try {
    const response = await cold.actions().request(
      new Request("http://host/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ADMISSION_RESEND_HEADER]: new Date().toISOString(),
        },
        body: JSON.stringify(admission),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(cold.calls).toEqual([]);
  } finally {
    await cold.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("W7c an intact journal admits a future re-send as new work", async () => {
  const admission = memberWrite();
  const dir = await mkdtemp(join(tmpdir(), "pe-intact-future-"));
  const cold = await fixtureNative(dir);
  try {
    const response = await cold.actions().request(
      new Request("http://host/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ADMISSION_RESEND_HEADER]: new Date(Date.now() + 600_000).toISOString(),
        },
        body: JSON.stringify(admission),
      }),
    );
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    expect(await cold.journal.wait(admission.id)).toMatchObject({ id: admission.id });
    expect(await cold.journal.list(undefined, admission.id)).toHaveLength(1);
  } finally {
    await cold.close();
    await rm(dir, { recursive: true, force: true });
  }
});
