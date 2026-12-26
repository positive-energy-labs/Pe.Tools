import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import {
  bootHost,
  DOC_KEY,
  jsonReply,
  openMcpSession,
  rawHttp,
  SESSION_ID,
} from "./action-host.ts";

const POD = "snowdon-circuits";

test("Pea's catalog lists a Pod's Work, and Pea reads and edits it with its own tools, and raw patches on a declared cell are refused", async () => {
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-pea-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  mkdirSync(pods, { recursive: true });
  cpSync(resolve(import.meta.dirname, "../../../../examples/pods", POD), join(pods, POD), {
    recursive: true,
  });
  const host = await bootHost({
    isolatedRoot,
    mcpSessions: new Map([
      [
        "pea-pod-bearer",
        {
          thread: "thr-pod",
          turn: "turn-pod",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  try {
    const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-pod-bearer" });
    const target = { documentKey: DOC_KEY, session: SESSION_ID };
    const subject = subjectCode({
      keyKind: "UniqueId",
      key: uniqueIdSchema.parse("bbbbbbbb-1111-2222-3333-444444444444-0000b002"),
    });
    const cell = { at: "cell", product: POD, cell: "overrides", subject };

    const catalog = await rawHttp(
      `${host.baseUrl}/pe/capabilities?target=${DOC_KEY}&session=${SESSION_ID}`,
      { headers: { authorization: "Bearer pea-pod-bearer" } },
    );
    expect(JSON.parse(catalog.text).capabilities, catalog.text.slice(0, 400)).toEqual(
      expect.arrayContaining(
        ["", ".edit", ".history"].map((suffix) =>
          expect.objectContaining({ key: `route:${POD}${suffix}` }),
        ),
      ),
    );

    const read = () => pea.callTool("pe_read", { key: `route:${POD}`, ...target });
    const fresh = await read();
    expect(fresh.parsed, fresh.text).toMatchObject({ ok: true, result: { revision: 0 } });
    expect(fresh.text.length).toBeLessThan(20_000);

    const edit = (input: object, expectedRevision: number) =>
      pea.callTool("pe_do", { key: `route:${POD}.edit`, ...target, expectedRevision, input });
    const done = await edit({ edits: [{ target: cell, value: { length: "120" } }] }, 0);
    expect(done.parsed, done.text).toMatchObject({ ok: true, result: { ok: true } });

    const kept = await read();
    expect(kept.parsed, kept.text).toMatchObject({
      ok: true,
      result: {
        revision: 1,
        doc: { overrides: { [subject]: { suggestion: { value: { length: "120" }, by: "pea" } } } },
      },
    });

    const patched = await edit(
      { patches: [{ path: ["overrides", subject, "edit"], value: { value: { length: "1" } } }] },
      1,
    );
    expect(patched.isError, patched.text).toBe(true);
    expect(patched.text).toContain("send payload {edits:");
  } finally {
    await host.close();
  }
}, 60_000);
