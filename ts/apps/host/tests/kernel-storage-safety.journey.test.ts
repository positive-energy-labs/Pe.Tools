import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { ADMISSION_RESEND_HEADER } from "@pe/agent-contracts";
import { selectedAct } from "./bridge-fixture.ts";
import { fixtureNative } from "./fixture-native.ts";

function memberWrite() {
  return {
    id: crypto.randomUUID(),
    key: "pod.member.write",
    target: { kind: "host" as const },
    input: { pod: "journal-proof", path: "settings/fixture.json", content: "{}" },
  };
}

test("E8 cold HTTP reentry keeps a running write through torn rows and does not redispatch", async () => {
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
    await copyFile(
      join(dir, "partition-operations.json"),
      join(coldDir, "partition-operations.json"),
    );
    const durable = (await readFile(join(coldDir, "partition-operations.json"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .flatMap((line) =>
        line.receipt?.body?.kind === "action" && line.receipt.body.value.id === admission.id
          ? [line.receipt.body.value]
          : [],
      )
      .at(-1);
    expect(durable).toMatchObject({
      state: "running",
      steps: expect.arrayContaining([
        expect.objectContaining({
          key: "scripting.execute",
          state: "running",
          dispatchedAt: expect.any(String),
        }),
      ]),
    });
    const coldPath = join(coldDir, "partition-operations.json");
    const lines = (await readFile(coldPath, "utf8")).trim().split("\n");
    const mapping = lines.findIndex((line) => line.includes("action-request"));
    expect(mapping).toBeGreaterThan(0);
    lines[mapping] = '{"mapping":';
    await writeFile(coldPath, [...lines, '{"receipt":'].join("\n"));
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

// ADR 0065 leaves a rejected journal untouched until the first real save. The journey above
// proves recovery of a running write from a current journal with damaged rows.
test("E8 a real action can save over a rejected journal", async () => {
  const admission = memberWrite();
  const dir = await mkdtemp(join(tmpdir(), "pe-corrupt-journal-"));
  const path = join(dir, "partition-operations.json");
  const corrupt = Buffer.from("corrupt journal header\n", "utf8");
  await writeFile(path, corrupt);
  const cold = await fixtureNative(dir);
  try {
    expect(await readFile(path)).toEqual(corrupt);
    const response = await cold.actions()(admission);
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    expect(JSON.parse((await readFile(path, "utf8")).split("\n")[0]!)).toEqual({
      version: 8,
      discarded: expect.any(String),
    });
    expect(await readFile(path, "utf8")).not.toContain(corrupt.toString("utf8"));
  } finally {
    await cold.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// The replay guard (MAP decision log 2026-11-12). A discarded journal knows nothing, so an
// admission that is re-sent to it (`ADMISSION_RESEND_HEADER`: an earlier send may have arrived)
// may already have run. It is refused with the reason and never dispatched as a new action. The
// refusal holds across a restart because the rejected header remains until a save.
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
  const path = join(dir, "partition-operations.json");
  await writeFile(path, Buffer.from("corrupt journal header\n", "utf8"));
  let cold: Awaited<ReturnType<typeof fixtureNative>> | undefined;
  try {
    for (const start of ["the start that discards", "the next start"]) {
      cold = await fixtureNative(dir);
      const post = cold.actions();
      const refused = await post.request(resend());
      const said = await refused.text();
      expect(refused.status, `${start}: ${said}`).toBe(409);
      expect(JSON.parse(said), start).toMatchObject({
        error: {
          code: "journal.discarded",
          message: expect.stringMatching(/^The host cannot verify whether action .* already ran\./),
          details: { notDispatched: true, error: expect.stringMatching(/^The host cannot verify/) },
        },
      });
      expect(said, start).toContain(admission.id);
      expect(cold.calls, start).toEqual([]);
      expect(await cold.journal.list(undefined, admission.id), start).toEqual([]);
      expect(await readFile(path, "utf8")).toBe("corrupt journal header\n");
      for (const sentAt of ["2000-01-01T00:00:00.000Z", "", "1", "not-a-time"]) {
        const request = resend();
        request.headers.set(ADMISSION_RESEND_HEADER, sentAt);
        const invalid = await post.request(request);
        expect(invalid.status, sentAt).toBe(409);
        expect(await invalid.json()).toMatchObject({
          error: { code: "journal.discarded", details: { notDispatched: true } },
        });
      }
      expect(cold.calls, start).toEqual([]);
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
  await writeFile(join(dir, "partition-operations.json"), "corrupt journal header\n");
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
    await writeFile(join(dir, "partition-operations.json"), "corrupt journal header\n");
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
  await writeFile(join(dir, "partition-operations.json"), '{"version":8,"discarded":"x"}\n');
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

test("conflicting opaque mappings skip affected rows, preserve others, and close replay", async () => {
  const original = await mkdtemp(join(tmpdir(), "pe-journal-conflict-source-"));
  const coldDir = await mkdtemp(join(tmpdir(), "pe-journal-conflict-cold-"));
  const warm = await fixtureNative(original);
  let cold: Awaited<ReturnType<typeof fixtureNative>> | undefined;
  const affected = memberWrite();
  const second = memberWrite();
  const unaffected = { ...second, input: { ...second.input, path: "settings/other.json" } };
  try {
    const actions = warm.actions();
    expect((await actions(affected)).status).toBeLessThan(400);
    expect((await actions(unaffected)).status).toBeLessThan(400);
    const bytes = await readFile(join(original, "partition-operations.json"), "utf8");
    const mapping = bytes
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find(({ mapping }) => mapping?.[0] === JSON.stringify(["action", affected.id])).mapping;
    const path = join(coldDir, "partition-operations.json");
    const conflict =
      bytes +
      JSON.stringify({ mapping: [JSON.stringify(["action", "other-conflict"]), mapping[1]] }) +
      "\n";
    await writeFile(path, conflict);
    cold = await fixtureNative(coldDir);
    expect((await cold.journal.list()).map((row) => row.id)).toEqual([unaffected.id]);
    expect(await readFile(path, "utf8")).toBe(conflict);
    expect((await cold.actions()(affected)).status).toBe(409);
    expect(cold.calls).toEqual([]);
    await writeFile(path, bytes);
    expect((await cold.journal.list()).map((row) => row.id).sort()).toEqual(
      [affected.id, unaffected.id].sort(),
    );
  } finally {
    await warm.close();
    await cold?.close();
    await rm(original, { recursive: true, force: true });
    await rm(coldDir, { recursive: true, force: true });
  }
});
