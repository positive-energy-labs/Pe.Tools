import { runHost, runAction } from "./run-helpers.ts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { PIPE } from "./j10-world.ts";
import { bootSpaceHost, NATIVE_REHEARSAL, type RehearsalAsk } from "./space-host.ts";
import {
  beam,
  DOC,
  FENCE,
  LINKED,
  occupiedSnapshot,
  sha,
  stage,
  trialRegion,
} from "./space-snapshot-fixtures.ts";
import { digestOf, duct, spool, wall } from "./sync-spool-fixtures.ts";

const at = (minute: number) => `2026-12-16T10:0${minute}:00.000Z`;
const after = (revision: number) => ({ key: DOC, source: DOC, fence: FENCE, revision });

async function peaHost(sessions: boolean, prepare: (spoolRoot: string) => void = () => {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-design-doors-"));
  prepare(join(stateRoot, "state", "cache", "sync-spool"));
  let scene: unknown = null;
  let region: unknown = null;
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions,
    roster: () => LINKED,
    reply: (key, body) => {
      if (key.startsWith("revit.detail.space-")) return scene;
      if (key !== NATIVE_REHEARSAL) return null;
      const { run, alternative } = body as RehearsalAsk;
      return rehearsalOutcome(
        {
          run,
          alternative,
          recipeSha256: sha(new TextEncoder().encode("recipe")),
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [],
        },
        { region },
      );
    },
  });
  const mcp = await host.mcp();
  type Request = { key: string; input: object; documentKey?: string };
  const tool = async (kind: "query" | "action", { key, input, documentKey }: Request) => {
    const { parsed } = await (kind === "action"
      ? runAction(mcp, key, input, { kind: "host" })
      : key === "reads.value"
        ? runHost(mcp, key, { body: input })
        : runHost(
            mcp,
            "operation.call",
            { body: { key, request: input } },
            documentKey,
            documentKey ? "revit-space-session" : undefined,
          ));
    return parsed.spilled ? JSON.parse(readFileSync(String(parsed.path), "utf8")) : parsed;
  };
  return {
    host,
    mcp,
    tool,
    ask: async (kind: "query" | "action", request: Request) => {
      const answer = await tool(kind, request);
      expect(answer.status, JSON.stringify(answer)).toBe("succeeded");
      return kind === "action" ? answer.result.result : answer.result;
    },
    capture: (value: { scene?: unknown; region?: unknown }) => {
      scene = value.scene ?? null;
      region = value.region ?? null;
    },
    close: async () => {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

test("Pea forks today, proposes, asks, compares, rehearses and adopts with what each row tells it", async () => {
  const pea = await peaHost(true);
  try {
    const input = { document: DOC };
    expect(await pea.ask("query", { key: "alternatives.list", input })).toEqual({
      alternatives: [],
    });

    const bounds = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };
    const staged = stage(pea.host.stateDir, {
      snapshot: occupiedSnapshot(),
      chunks: [beam.chunk.bytes],
    });
    pea.capture({ scene: { evidence: { documentKey: DOC, staging: staged.receipt } } });
    await pea.ask("query", {
      key: "revit.detail.space-scene",
      documentKey: DOC,
      input: { bounds },
    });

    const forked = await pea.ask("action", {
      key: "alternatives.fork",
      input: { document: DOC, name: "Pipe under the beam" },
    });
    expect(forked).toMatchObject({ revision: 0, name: "Pipe under the beam" });
    const { alternativeId } = forked;
    const edited = await pea.ask("action", {
      key: "alternatives.edit",
      input: { alternativeId, expectedRevision: 0, edits: [PIPE] },
    });
    expect(edited).toMatchObject({ revision: 1, latest: 1 });
    const alternative = { id: alternativeId, revision: 1 };

    const question = { kind: "census", census: { box: [10, 12, 2, 20, 18, 6] } };
    const asked = await pea.ask("query", {
      key: "space.query",
      input: { alternative, question },
    });
    expect(asked, JSON.stringify(asked)).toMatchObject({
      status: "answered",
      selection: { origin: "proposed" },
    });
    expect(JSON.stringify(asked.answer)).toContain("Pipes");

    const compared = await pea.ask("query", {
      key: "decision.compare",
      input: {
        document: DOC,
        left: { kind: "live" },
        right: { kind: "alternative", alternativeId },
      },
    });
    expect(compared.right.work[0].doc).toEqual({ edits: [PIPE] });
    expect(compared.diff.workChanges[0]).toMatchObject({ presence: "right" });

    pea.capture({ region: stage(pea.host.stateDir, trialRegion()).receipt });
    const rehearse = { kind: "duct-heal", ductHeal: { groups: [] } };
    const ran = await pea.ask("query", {
      key: "rehearsal.run",
      documentKey: DOC,
      input: { ...rehearse, alternative },
    });
    expect(ran).toMatchObject({ state: "confirmed", alternative });
    const picture = await pea.tool("query", {
      key: "space.query",
      input: {
        alternative: { ...alternative, rehearsal: ran.run },
        question: { kind: "scene", scene: { bounds } },
      },
    });
    for (const kind of ["slice", "census", "sweep"])
      expect(JSON.stringify(picture)).toContain(kind);
    const unbound = await pea.tool("query", {
      key: "rehearsal.run",
      documentKey: DOC,
      input: rehearse,
    });
    expect(JSON.stringify(unbound)).toContain("op:alternatives.fork starts one");

    const stale = await pea.tool("action", {
      key: "alternatives.edit",
      input: { alternativeId, expectedRevision: 0, edits: [] },
    });
    expect(stale.ok).not.toBe(true);
    expect(JSON.stringify(stale)).toContain("send again with expectedRevision 1");
    const wrong = await pea.tool("action", {
      key: "alternatives.edit",
      input: { alternativeId, expectedRevision: 1, edits: [{ id: "a", kind: "move" }] },
    });
    expect(JSON.stringify(wrong)).toContain("edits[0].delta");

    const adopted = await pea.ask("action", {
      key: "alternatives.adopt",
      input: { alternativeId, expectedRevision: 1 },
    });
    expect(adopted).toMatchObject({
      kind: "nothing-to-adopt",
      skipped: [{ id: PIPE.id, reason: "spatial-proposal" }],
    });
    const { alternatives } = await pea.ask("query", { key: "alternatives.list", input });
    expect(alternatives).toMatchObject([{ alternativeId, latest: 1 }]);
  } finally {
    await pea.close();
  }
}, 60_000);

test("Pea finds sync ids where the row says, compares them with Revit closed, and a gap names what to do", async () => {
  const pea = await peaHost(false, (root) => {
    spool(root, { at: at(1), after: after(7), digest: digestOf([wall(0), duct], 1, DOC) });
    spool(root, { at: at(3), after: after(8), digest: digestOf([wall(3), duct], 2, DOC) });
    spool(root, { at: at(5), after: after(9) });
    spool(root, {
      at: at(7),
      after: after(10),
      digest: digestOf([wall(3)], 3, DOC, "physical-v1"),
    });
  });
  try {
    const read = async () => {
      const { value } = await pea.ask("query", {
        key: "reads.value",
        input: {
          read: "shell.activity",
          args: { fromMs: Date.parse(at(0)), toMs: Date.parse(at(9)) },
        },
      });
      return value.rows.filter((r: { source: string }) => r.source === "sync");
    };
    await expect.poll(async () => (await read()).length).toBe(4);
    const [first, moved, uncaptured, otherScope] = await read();
    const compare = (before: string, afterId: string) =>
      pea.tool("query", {
        key: "document.sync.compare",
        input: { before, after: afterId },
      });
    expect((await compare(first.id, moved.id)).result).toMatchObject({
      status: "compared",
      moved: [{ uniqueId: "wall-uid-101", from: { minX: 0 }, to: { minX: 3 } }],
      arrived: [],
      departed: [],
      changed: [],
      unchanged: 1,
    });
    const [{ from, to }] = (await compare(first.id, moved.id)).result.moved;
    const drawn = [from, to]
      .map(
        (box, index) =>
          `<rect x="${box.minX}" y="${-box.maxY}" width="${box.maxX - box.minX}" height="${box.maxY - box.minY}" fill="none" stroke="${["#ff0000", "#0000ff"][index]}" stroke-width="0.2"/>`,
      )
      .join("");
    const published = await runHost(pea.mcp, "page.publish", {
      body: {
        kind: "page",
        slug: "what-moved",
        title: "What moved",
        html: `<!doctype html><html><head><title>What moved</title></head><body><svg viewBox="-5 -15 30 30" width="600">${drawn}</svg></body></html>`,
      },
    });
    expect(published.parsed, published.text).toMatchObject({ status: "succeeded" });
    const none = (await compare(randomUUID(), randomUUID())).result;
    expect(none.status).toBe("gap");
    expect(none.gaps[0].reason).toContain("not workshared, or Pe was not running");
    const gap = (await compare(moved.id, uncaptured.id)).result;
    expect(gap.gaps).toHaveLength(1);
    expect(gap.gaps[0].reason).toContain("Choose another sync row whose captureOutcome");
    const mixed = await compare(moved.id, otherScope.id);
    expect(mixed.ok).not.toBe(true);
    expect(JSON.stringify(mixed)).toContain("Choose another sync row whose captureOutcome");
  } finally {
    await pea.close();
  }
}, 60_000);
