import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";
import { call, human, ok, timeline } from "./j10-door.ts";
import { BEFORE, capture, CROSSING, FENCE, sweep } from "./j10-world.ts";
import { bootSpaceHost } from "./space-host.ts";
import { duct, local2 as document } from "./sync-spool-fixtures.ts";

const other = { ...FENCE, incarnationId: "inc-2", openId: "open-2" };
const target = (fence: typeof FENCE) => ({
  [HOST_RPC_DOCUMENT_KEY_HEADER]: document,
  [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(fence)),
});

for (const first of [true, false]) {
  test(`owner-preland-4: Compare, Space and History with captured copy ${first ? "first" : "last"}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-openings-"));
    const host = await bootSpaceHost({
      stateRoot: root,
      doc: document,
      sessions: true,
      fence: FENCE,
      copy: { sessionId: first ? "z-copy" : "a-copy", fence: other },
      reply: (key) =>
        key === "revit.detail.space-scene"
          ? capture(join(root, "state"), document, 9, BEFORE)
          : null,
    });
    try {
      expect(await host.openings()).toEqual(first ? ["open-1", "open-2"] : ["open-2", "open-1"]);
      const captured = await host.http(
        "/call",
        {
          key: "revit.detail.space-scene",
          request: { elementIds: [duct.elementId] },
        },
        human,
        { document },
      );
      expect(captured.status, captured.text).toBe(200);
      const observation = captured.json.evidence.observationId;
      const before = host.wire.count();
      const question = sweep(CROSSING);
      const point = await ok(host, "/pe/history", { kind: "captured", document });
      const compare = (headers = {}, ask = true) =>
        call(
          host,
          "decision.compare",
          {
            document,
            left: { kind: "point", pointId: point.id },
            right: { kind: "live", document },
            ...(ask ? { question } : {}),
          },
          200,
          headers,
        );
      const space = (headers = {}) =>
        call(host, "space.query", { documentKey: document, question }, 200, headers);
      const { left, right } = await compare();
      const gap = {
        kind: "ambiguous-opening",
        openings: [FENCE, other],
        reason: expect.stringMatching(/open-1.*open-2/),
      };
      expect.soft(point.openingGap).toEqual(gap);
      const withoutQuestion = await compare({}, false);
      expect(withoutQuestion.right.side.gaps).toEqual([{ subject: "Space evidence", ...gap }]);
      expect(withoutQuestion.right.spatialAnswer).toBeNull();
      for (const view of [left, right]) {
        expect.soft(view.side.basisId).toBeNull();
        expect.soft(view.side.gaps).toContainEqual({ subject: "Space evidence", ...gap });
        expect.soft(view.spatialAnswer).toMatchObject({ status: "gap", gap, provenance: null });
      }
      expect
        .soft((await timeline(host, document)).find((e) => e.source.id === point.id)?.detail)
        .toMatch(/open-1.*open-2/);
      const answered = {
        status: "answered",
        provenance: { observationIds: [observation] },
        answer: { verdict: "full-blocked" },
      };
      expect.soft((await compare(target(FENCE))).right.spatialAnswer).toMatchObject(answered);
      expect
        .soft((await compare(target(other))).right.spatialAnswer)
        .toMatchObject({ status: "gap", gap: { kind: "missing-observation" } });
      expect
        .soft((await compare(target({ ...other, keyEpoch: 1 }))).right.spatialAnswer)
        .toMatchObject({ status: "gap", gap: { kind: "stale-opening" } });
      expect.soft(await space(target(FENCE))).toMatchObject(answered);
      expect.soft(await space()).toMatchObject({ status: "gap", gap, provenance: null });
      expect(host.wire.count()).toBe(before);
    } finally {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
}
