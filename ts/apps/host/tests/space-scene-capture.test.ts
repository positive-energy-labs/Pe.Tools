/**
 * A live scene question's own capture, through the one Space dispatch: a real desktop host over a
 * scripted Revit transport and the real built `Pe.Space.Runner`. The capture's picture bytes and
 * receipt are the C# projector's own output (projected once by the runner before the host boots).
 *
 * 1. A capture that retains no evidence (overview, context none, a mesh focus drawn by proximity:
 *    `Scene.Write` stages no snapshot for any of them) answers its own question by digest, once;
 *    asking again makes zero Revit calls.
 * 2. Evidence retained for one element never answers a scene focused on another: the engine names
 *    the absent focus as outside its reach, and the host captures it.
 * 3. A busy Revit queue (refused before dispatch) reaches the caller as `revit.busy`, the one code
 *    a caller retries on; the next ask, once Revit takes it, answers.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { readPeError } from "@pe/host-contracts/pe-api";
import { SpaceRunner } from "@pe/host-core";
import { desktopSpaceRunnerLayer } from "../src/local/index.ts";
import { mintContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";
import { bootSpaceHost, refusedReply } from "./space-host.ts";
import { encodeSolidBoxChunk, RUNNER_BINARY } from "./space-fixtures.ts";
import { DOC, FENCE, hostSource, sha, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

type Representation = "overview" | "none" | "meshes";
const human = mintContext({ kind: "human", via: "local" });
const chunkOf = (uniqueId: string, elementId: number, minX: number) =>
  encodeSolidBoxChunk({
    docKey: DOC,
    elementId,
    uniqueId,
    category: "Ducts",
    box: { minX, minY: 0, minZ: 0, maxX: minX + 2, maxY: 1, maxZ: 1 },
  });
const ductA = chunkOf("duct-a", 700, 0);
const ductB = chunkOf("duct-b", 701, 3);
const placedRef = (uniqueId: string, elementId: number, chunk: typeof ductA) => ({
  elementId,
  subjectUniqueId: uniqueId,
  chunkSha256: chunk.ref.sha256,
  outcome: "acquired",
  reason: "none",
});
/** A retained capture as `Scene.Write` stages it when it searched one complete region. */
const snapshotHolding = (token: string, refs: unknown[], chunks: (typeof ductA)[]) =>
  snapshotOf({
    token,
    revision: 9,
    observedAt: "2026-12-17T11:00:00Z",
    reach: { minX: -8, minY: -8, minZ: -8, maxX: 13, maxY: 9, maxZ: 9 },
    sources: [hostSource(9)],
    placed: [{ sourceIndex: 0, elements: refs }],
    chunks: chunks.map((c) => c.ref),
  });
const sceneQuestion = (focus: string[], contextRepresentation: Representation) => ({
  kind: "scene",
  scene: {
    focus: focus.map((subjectUniqueId) => ({
      documentKey: DOC,
      placement: { hostDocumentKey: DOC, linkUniqueId: null },
      subjectUniqueId,
    })),
    contextPaddingFt: 4,
    contextRepresentation,
    maxTriangles: 50_000,
  },
});

/** The C# projector's PSC1 bytes and receipt for one focus scene (what the native op returns). */
async function projectedCapture(representation: Representation) {
  const stagingRoot = mkdtempSync(join(tmpdir(), "pe-space-capture-"));
  try {
    const response = (await settle(
      Effect.gen(function* () {
        return yield* (yield* SpaceRunner).replay({
          request: {
            schemaVersion: 1,
            snapshot: snapshotHolding(
              "producer",
              [placedRef("duct-a", 700, ductA), placedRef("duct-b", 701, ductB)],
              [ductA, ductB],
            ),
            question: sceneQuestion(["duct-a"], representation),
          },
          chunks: [ductA.chunk, ductB.chunk],
        });
      }).pipe(
        Effect.provide(
          desktopSpaceRunnerLayer({ command: { executable: RUNNER_BINARY }, stagingRoot }),
        ),
      ),
    )) as Record<string, any>;
    expect(response.status, JSON.stringify(response.gap)).toBe("answered");
    const artifact = response.scene.artifact;
    const bytes = readFileSync(join(stagingRoot, artifact.evidence.staging.token, "scene.psc1"));
    expect(sha(bytes)).toBe(artifact.id);
    return { artifact, bytes };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

async function withHost(
  reply: (key: string, body: unknown) => unknown,
  run: (
    ask: (question: unknown) => Promise<{ status: number; json: any; text: string }>,
  ) => Promise<void>,
) {
  const stateRoot = join(tmpdir(), `pe-space-capture-${randomUUID()}`);
  const live = await bootSpaceHost({ stateRoot, doc: DOC, fence: FENCE, sessions: true, reply });
  stateDirOf.current = live.stateDir;
  try {
    await run(
      async (question) =>
        (await live.http(
          "/call",
          { key: "space.query", request: { documentKey: DOC, question } },
          human,
          { document: DOC },
        )) as { status: number; json: any; text: string },
    );
  } finally {
    await live.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}
const stateDirOf: { current: string } = { current: "" };

describe("a live scene question's own capture", () => {
  test.each(["overview", "none", "meshes"] as const)(
    "a %s capture that retains no evidence answers its own question once",
    async (representation) => {
      expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
      const { artifact, bytes } = await projectedCapture(representation);
      const asked: unknown[] = [];
      await withHost(
        (key, body) => {
          if (key !== "revit.detail.space-scene") return null;
          asked.push(body);
          // Scene.Write stages the picture alone: it searched no complete region.
          const staged = stage(stateDirOf.current, { scene: bytes });
          return {
            ...artifact,
            evidence: { ...artifact.evidence, observationId: null, staging: staged.receipt },
          };
        },
        async (ask) => {
          const question = sceneQuestion(["duct-a"], representation);
          const first = await ask(question);
          expect(first.status, first.text).toBe(200);
          expect(asked, "one capture of exactly the named focus").toEqual([
            {
              uniqueIds: ["duct-a"],
              contextPaddingFt: 4,
              contextRepresentation: representation,
              maxTriangles: 50_000,
            },
          ]);
          expect(first.json.status, JSON.stringify(first.json.gap)).toBe("answered");
          expect(first.json.answer.artifact.id).toBe(artifact.id);
          // No retained observation stands behind it, and the answer says so.
          expect(first.json.provenance).toMatchObject({
            observationId: null,
            basis: { key: DOC, revision: 9 },
          });
          expect(first.json.answer.artifact.evidence.observationId).toBeNull();
          const again = await ask(question);
          expect([again.json.status, again.json.answer?.artifact.id]).toEqual([
            "answered",
            artifact.id,
          ]);
          expect(asked, "asking again makes zero Revit calls").toHaveLength(1);
        },
      );
    },
    60_000,
  );

  test("evidence retained for one element never answers a scene focused on another", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const asked: Array<{ uniqueIds?: string[] }> = [];
    await withHost(
      (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        const request = body as { uniqueIds?: string[] };
        asked.push(request);
        const [id] = request.uniqueIds ?? [];
        const [ref, chunk] =
          id === "duct-b"
            ? [placedRef("duct-b", 701, ductB), ductB]
            : [placedRef("duct-a", 700, ductA), ductA];
        const staged = stage(stateDirOf.current, {
          snapshot: snapshotHolding(`capture-${id}`, [ref], [chunk]),
          chunks: [chunk.chunk.bytes],
        });
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      },
      async (ask) => {
        const a = await ask(sceneQuestion(["duct-a"], "meshes"));
        expect(a.json.status, JSON.stringify(a.json.gap)).toBe("answered");
        expect(asked.map((r) => r.uniqueIds)).toEqual([["duct-a"]]);
        const b = await ask(sceneQuestion(["duct-b"], "meshes"));
        expect(
          asked.map((r) => r.uniqueIds),
          "the absent focus is captured",
        ).toEqual([["duct-a"], ["duct-b"]]);
        expect(b.json.status, JSON.stringify(b.json.gap)).toBe("answered");
        expect(b.json.answer.artifact.scene.focusElements).toBe(1);
      },
    );
  }, 60_000);

  test("a busy Revit queue reaches the caller as revit.busy, and the next ask answers", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    let busy = true;
    await withHost(
      (key) => {
        if (key !== "revit.detail.space-scene") return null;
        if (busy) return refusedReply("op.queue-unresponsive", "Revit's queue is not draining.");
        const staged = stage(stateDirOf.current, {
          snapshot: snapshotHolding("capture", [placedRef("duct-a", 700, ductA)], [ductA]),
          chunks: [ductA.chunk.bytes],
        });
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      },
      async (ask) => {
        const refused = await ask(sceneQuestion(["duct-a"], "meshes"));
        expect([refused.status, refused.json?.error?.code], refused.text).toEqual([
          503,
          "revit.busy",
        ]);
        // Read exactly as the web's host client reads it: the problem's `refusal.code` is the field
        // the Picture's retry (`scene-source.ts`) compares with the shared code.
        const failure = await readPeError(
          new Response(refused.text, {
            status: refused.status,
            headers: { "content-type": "application/problem+json" },
          }),
        );
        const { REVIT_BUSY } = await import("@pe/host-contracts/operation-types");
        expect((failure.details as { refusal?: { code?: string } }).refusal?.code).toBe(REVIT_BUSY);
        busy = false;
        const answered = await ask(sceneQuestion(["duct-a"], "meshes"));
        expect(answered.json.status, JSON.stringify(answered.json.gap)).toBe("answered");
      },
    );
  }, 60_000);
});
