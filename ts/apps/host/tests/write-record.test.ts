import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { actionReceiptSchema, touchedSchema } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { sha256Hex } from "@pe/host-core";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  rawHttp,
  SESSION_ID,
  type ExchangeFn,
} from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { writeRecord, type WriteReceipt } from "./write-record.ts";

const kept = writeRecord(
  ["Pe Write Room Fields"],
  { added: [10], modified: [5] },
  {
    deleted: { elements: [{ id: 40, uniqueId: null }], total: 1, unknown: 1 },
    failures: [
      {
        definition: "11111111-2222-4333-8444-555555555555",
        severity: "Warning",
        message: "Elements have duplicate 'Mark' values.",
        elements: [{ id: 5, uniqueId: "3f2b1c9e-0000-4000-8000-5-0005" }],
        fate: "Dismissed",
        resolution: null,
      },
    ],
  },
);
const gap = writeRecord(
  ["Edit"],
  {},
  {
    modified: { elements: [{ id: 7, uniqueId: null }], total: 1, unknown: 1 },
    gap: true,
    before: null,
    after: null,
  },
);
const undone: WriteReceipt = { ...writeRecord(["Edit"], { modified: [5] }), kept: false };
const said: Record<string, { touched: unknown; changes: WriteReceipt }> = {
  kept: { touched: { kind: "wrote", record: kept }, changes: kept },
  gap: { touched: { kind: "wrote", record: gap }, changes: gap },
  undone: { touched: { kind: "rolledBack" }, changes: undone },
};

const exchange: ExchangeFn = (_session, sent) => {
  const { requestId = randomUUID(), key, body } = JSON.parse(sent.body || "{}");
  if (key === "host.ops.catalog")
    return jsonReply({
      requestId,
      key,
      verdict: "ok",
      result: { hostContractVersion: HOST_CONTRACT_VERSION, keys: [key, "scripting.execute"] },
    });
  const script = String(body?.scriptContent ?? "kept");
  if (script === "lost") return Effect.die(new Error("socket closed before the reply"));
  const { touched, changes } = said[script]!;
  return jsonReply({
    requestId,
    key,
    verdict: "ok",
    transport: "sdk",
    opReceipt: {
      requestId,
      key,
      pid: process.pid,
      processStartUtc: "2026-12-24T09:00:00.000Z",
      verdict: "ok",
    },
    touched,
    ranOn: { key: DOC_KEY, fence: DOC_FENCE },
    result: {
      status: "Succeeded",
      output: script,
      diagnostics: [],
      revitVersion: "2026",
      targetFramework: "net8.0-windows",
      executionId: requestId,
      ...(key === "scripting.execute" && { changes }),
    },
  });
};

test("an operation and a script that changed the same elements answer with one record", async () => {
  const host = await bootHost({ exchange });
  try {
    const answers = [];
    for (const key of ["rooms.write", "scripting.execute"]) {
      const { outcome } = await settle(
        host.fleet.dispatch({
          requestId: randomUUID(),
          intentSha: sha256Hex(key),
          sessionId: SESSION_ID,
          key,
          body: {},
          target: { key: DOC_KEY, fence: DOC_FENCE },
          via: null,
        }),
      );
      expect(outcome).toMatchObject({ kind: "succeeded" });
      answers.push("touched" in outcome ? outcome.touched : null);
    }
    expect(answers[0]).toEqual({ kind: "wrote", record: kept });
    expect(answers[1]).toEqual(answers[0]);
    expect(
      touchedSchema.safeParse({
        kind: "wrote",
        record: { ...kept, deleted: { elements: [], total: 1 } },
      }).success,
    ).toBe(false);
    expect(
      touchedSchema.safeParse({
        kind: "wrote",
        transactions: ["Edit"],
        added: 0,
        modified: 1,
        deleted: 0,
      }).success,
    ).toBe(false);
  } finally {
    await host.close();
  }
});

test("the record, a gap, a rollback and a lost reply are stored and read back after a restart", async () => {
  const first = await bootHost({ exchange });
  const context = mintContext({ kind: "human", via: "cli" });
  const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(context) };
  const ids: Record<string, string> = {};
  const shared = () => readdirSync(join(first.isolatedRoot, "shared-drive"), { recursive: true });
  const sharedBefore = shared();
  try {
    try {
      for (const script of ["kept", "gap", "undone", "lost"]) {
        const id = (ids[script] = randomUUID());
        const admitted = await rawHttp(`${first.baseUrl}/actions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id,
            key: "scripting.execute",
            target: { kind: "document", key: DOC_KEY, fence: first.currentFence() },
            input: { scriptContent: script },
          }),
        });
        expect(admitted.status, admitted.text).toBe(202);
        await settle(first.journal.wait(id));
      }
    } finally {
      await first.close();
    }
    expect(shared()).toEqual(sharedBefore);
    const disk = new DatabaseSync(first.dbPath, { readOnly: true });
    const stored = (script: string) =>
      JSON.parse(
        String(
          disk.prepare("SELECT receipt_json FROM command WHERE id = ?").get(ids[script]!)!
            .receipt_json,
        ),
      );
    try {
      expect(stored("kept").steps.at(-1).touched).toEqual({ kind: "wrote", record: kept });
      expect(stored("kept").result.changes).toEqual(kept);
      expect(stored("gap").steps.at(-1).touched.record).toMatchObject({
        gap: true,
        modified: { elements: [{ id: 7, uniqueId: null }], total: 1, unknown: 1 },
      });
    } finally {
      disk.close();
    }
    const second = await bootHost({ exchange, isolatedRoot: first.isolatedRoot });
    try {
      const read = async (script: string) =>
        actionReceiptSchema.parse(
          JSON.parse(
            (await rawHttp(`${second.baseUrl}/actions?id=${ids[script]}`, { headers })).text,
          )[0],
        );
      const keptRow = await read("kept");
      expect(keptRow).toMatchObject({ state: "succeeded", result: { changes: kept } });
      expect(keptRow.steps.at(-1)).toMatchObject({ touched: { kind: "wrote", record: kept } });
      expect((await read("gap")).steps.at(-1)).toMatchObject({
        touched: { kind: "wrote", record: gap },
      });
      const undoneRow = await read("undone");
      expect(undoneRow).toMatchObject({ state: "succeeded", result: { changes: { kept: false } } });
      expect(undoneRow.steps.at(-1)).toMatchObject({ touched: { kind: "rolledBack" } });
      const lost = await read("lost");
      expect(lost.state).toBe("unknown");
      expect(lost.outcome?.state).toBe("outcome-unknown");
      expect(lost.steps.at(-1)).not.toHaveProperty("touched");
    } finally {
      await second.close();
    }
  } finally {
    retireContext(context);
  }
});
