import {
  admitRequest,
  DoorRegistry,
  RequestIdentity,
  RunRegistry,
  type RequestIdentityValue,
} from "@pe/host-core";
import { createCasStore } from "@pe/host-internal/cas";
import { openPeDb, type PeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { capturePageUrl } from "../src/evidence/page-look.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, rawHttp } from "./action-host.ts";
import {
  createEvidenceLook,
  createEvidenceStore,
  evidenceRoutes,
  readPngDimensions,
} from "../src/evidence/routes.ts";
import {
  assertAcceptableWindowCapture,
  filterSeatWindows,
  listSeatWindows,
  measurePngPixels,
  UNWRITTEN_SENTINEL_RGB,
  WindowCaptureRejectedError,
  WS_EX_TOOLWINDOW,
  type SeatWindowCandidate,
} from "../src/evidence/window-look.ts";

const openedDbs: PeDb[] = [];
afterEach(() => {
  for (const db of openedDbs.splice(0)) db.close();
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const body = Buffer.concat([header.subarray(4), data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i++) crc = CRC_TABLE[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([header, data, tail]);
}

function encodeRgbPng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => readonly [number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelAt(x, y);
      const off = rowStart + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildAnnotatedPdf(): Buffer {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 7 0 R] >>\nendobj\n",
  ];
  const stream =
    "0.1 0.3 0.8 RG 2 w 72 600 m 540 600 l S 0.8 0.1 0.1 rg 72 520 200 40 re f BT /F1 18 Tf 0 0 0 rg 72 700 Td (MECHANICAL PLAN M-101) Tj ET";
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream\nendobj\n`,
  );
  objects.push("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  objects.push(
    "6 0 obj\n<< /Type /Annot /Subtype /FreeText /Rect [100 400 320 460] /T (Bluebeam Reviewer) /Contents (UPSIZE DUCT TO 24x14 PER RFI-12) /DA (/Helv 12 Tf 1 0 0 rg) >>\nendobj\n",
  );
  objects.push(
    "7 0 obj\n<< /Type /Annot /Subtype /Square /Rect [60 500 290 580] /T (MEP Lead) /Contents (REV CLOUD: VERIFY CLEARANCE) /C [1 0 0] >>\nendobj\n",
  );

  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

async function createTestFixture() {
  const root = await mkdtemp(join(tmpdir(), "pe-evidence-look-"));
  const db = openPeDb(join(root, "database", "pe.db"));
  openedDbs.push(db);
  const cas = createCasStore(join(root, "cas"));
  const store = createEvidenceStore(db, cas);
  return { root, db, cas, store };
}

const makeIdentity = (
  caller: RequestIdentityValue["caller"],
  readOnly: boolean,
): RequestIdentityValue => ({
  requestId: randomUUID(),
  caller,
  readOnly,
});

const anonymousId = makeIdentity({ kind: "anonymous" }, true);
const localOwnerId = makeIdentity({ kind: "human", via: "local" }, false);
const remoteOwnerId = makeIdentity({ kind: "human", via: "tailnet" }, false);
const readOnlyHumanId = makeIdentity({ kind: "human", via: "local" }, true);
const peaWriterId = makeIdentity({ kind: "pea", context: "t3:t1", thread: "t1" }, false);

const noopRunRegistry = Layer.succeed(RunRegistry, {
  open: () => Effect.void,
  apply: () => Effect.void,
  assertRunAdmission: () => Effect.void,
});

describe("unified Evidence table + single CAS + look service", () => {
  test("live headless Chromium Page capture writes to single CAS and deduplicates by sha256", async () => {
    const { root, store } = await createTestFixture();
    const look = createEvidenceLook({ store, scratchRoot: join(root, "scratch") });
    const html = `<!doctype html><html><head><title>Cut 3A MEP Page</title></head>
      <body style="margin:0;background:#eef3fa">
        <svg width="800" height="600" xmlns="http://www.w3.org/2000/svg">
          <rect x="0" y="0" width="800" height="600" fill="#eef3fa"/>
          <rect x="80" y="140" width="640" height="90" rx="8" fill="#1565c0"/>
          <rect x="80" y="280" width="640" height="90" rx="8" fill="#c62828"/>
          <circle cx="400" cy="255" r="55" fill="#2e7d32"/>
        </svg>
      </body></html>`;
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    const first = await look.look({
      kind: "page",
      url,
      width: 800,
      height: 600,
      fullPage: false,
      title: "Cut 3A MEP Page",
    });
    expect(first.kind).toBe("pixels");
    expect(first.access).toBe("shared");
    expect(first.mimeType).toBe("image/png");
    expect(first.width).toBe(800);
    expect(first.height).toBe(600);
    expect(first.deduplicated).toBe(false);
    expect(first.url).toBe(`/evidence/${first.id}`);

    const readBack = store.readBytes(first.id);
    expect(readBack).not.toBeNull();
    expect(createHash("sha256").update(readBack!.bytes).digest("hex")).toBe(first.sha256);
    expect(readPngDimensions(readBack!.bytes)).toEqual({ width: 800, height: 600 });

    const second = await look.look({
      kind: "page",
      url,
      width: 800,
      height: 600,
      fullPage: false,
      title: "Cut 3A MEP Page (repeat)",
    });
    expect(second.id).not.toBe(first.id);
    expect(second.sha256).toBe(first.sha256);
    expect(second.blobPath).toBe(first.blobPath);
    expect(second.deduplicated).toBe(true);
    expect(store.list()).toHaveLength(2);
  }, 30_000);

  test("LiteParse PDFium renders annotated PDF to CAS PNG and extracts Bluebeam FreeText/Square rects", async () => {
    const { root, store } = await createTestFixture();
    const look = createEvidenceLook({ store, scratchRoot: join(root, "scratch") });
    const synthPdf = join(root, "bluebeam-markup.pdf");
    await writeFile(synthPdf, buildAnnotatedPdf());

    const record = await look.look({
      kind: "pdf",
      path: synthPdf,
      page: 1,
      dpi: 150,
    });

    expect(record.kind).toBe("pixels");
    expect(record.access).toBe("shared");
    expect(record.mimeType).toBe("image/png");
    expect(record.width).toBeGreaterThan(500);
    expect(record.height).toBeGreaterThan(500);
    expect(record.sourceLabel).toBe("bluebeam-markup.pdf#page=1");

    const bytes = store.readBytes(record.id)?.bytes;
    expect(bytes?.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

    const annotations = record.annotations?.items ?? [];
    expect(annotations.length).toBeGreaterThanOrEqual(2);
    const freeText = annotations.find((a) => a.subtype.toLowerCase() === "freetext");
    const square = annotations.find((a) => a.subtype.toLowerCase() === "square");
    expect(freeText).toBeDefined();
    expect(freeText?.author).toBe("Bluebeam Reviewer");
    expect(freeText?.contents).toContain("UPSIZE DUCT TO 24x14");
    expect(freeText?.rect).toMatchObject({ width: 220, height: 60 });
    expect(square).toBeDefined();
    expect(square?.author).toBe("MEP Lead");
    expect(square?.contents).toContain("REV CLOUD");
    expect(square?.rect).toMatchObject({ width: 230, height: 80 });
    expect(
      (record.annotations?.vectorLines ?? 0) + (record.annotations?.vectorShapes ?? 0),
    ).toBeGreaterThan(0);
  }, 30_000);

  test("revit-view rejects injected pngBase64 and persists captured view and image into CAS", async () => {
    const { root, store } = await createTestFixture();
    const samplePng = encodeRgbPng(64, 48, (x, y) => [(x * 4) & 255, (y * 5) & 255, 120]);
    const imagePath = join(root, "plan.png");
    await writeFile(imagePath, samplePng);

    const unwired = createEvidenceLook({ store, scratchRoot: join(root, "scratch") });
    await expect(
      unwired.look({
        kind: "revit-view",
        documentKey: "doc:mechanical-1",
        viewName: "Level 1 Mechanical",
      }),
    ).rejects.toThrow(/unavailable/i);
    await expect(
      unwired.look({
        kind: "revit-view",
        documentKey: "doc:mechanical-1",
        pngBase64: samplePng.toString("base64"),
      } as never),
    ).rejects.toThrow();

    const wired = createEvidenceLook({
      store,
      scratchRoot: join(root, "scratch"),
      captureRevitView: async (target) => ({
        png: samplePng,
        sourceLabel: target.viewName ?? `view:${target.viewId}`,
        modelBounds: { minX: -10, minY: -5, maxX: 120, maxY: 85, units: "ft" },
        revision: "rev-42",
      }),
    });
    const modelEv = await wired.look({
      kind: "revit-view",
      documentKey: "doc:mechanical-1",
      viewName: "Level 1 Mechanical",
      runId: "run-abc",
    });
    expect(modelEv.kind).toBe("model");
    expect(modelEv.access).toBe("shared");
    expect(modelEv.documentKey).toBe("doc:mechanical-1");
    expect(modelEv.revision).toBe("rev-42");
    expect(modelEv.modelBounds).toEqual({
      minX: -10,
      minY: -5,
      maxX: 120,
      maxY: 85,
      units: "ft",
    });
    expect(modelEv.runId).toBe("run-abc");

    const imgEv = await wired.look({ kind: "image", path: imagePath });
    expect(imgEv.kind).toBe("pixels");
    expect(imgEv.access).toBe("shared");
    expect(imgEv.sha256).toBe(modelEv.sha256);
    expect(imgEv.deduplicated).toBe(true);
  });

  test("S4: wired app.ts routes capture revit-view by name, id, and active view over /pe/mcp and /evidence/look", async () => {
    const share = await mkdtemp(join(tmpdir(), "pe-s4-revit-view-"));
    const namedPng = encodeRgbPng(48, 36, (x, y) => [200, (x * 5) & 255, (y * 6) & 255]);
    const idPng = encodeRgbPng(48, 36, (x, y) => [(x * 5) & 255, 200, (y * 6) & 255]);
    const activePng = encodeRgbPng(48, 36, (x, y) => [(x * 5) & 255, (y * 6) & 255, 200]);
    const namedPath = join(share, "named.png");
    const idPath = join(share, "id.png");
    const activePath = join(share, "active.png");
    await writeFile(namedPath, namedPng);
    await writeFile(idPath, idPng);
    await writeFile(activePath, activePng);

    const seenRequests: Array<{ key?: string; body?: Record<string, unknown> }> = [];
    const host = await bootHost({
      exchange: (_sid, req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as {
              key?: string;
              body?: Record<string, unknown>;
              requestId?: string;
            })
          : {};
        seenRequests.push({ key: parsed.key, body: parsed.body });
        if (parsed.key === "revit.context.view-image") {
          const target = parsed.body?.target as { id?: number; name?: string } | undefined;
          const filePath = target?.id ? idPath : target?.name ? namedPath : activePath;
          const png = target?.id ? idPng : target?.name ? namedPng : activePng;
          const label = target?.id ? `View #${target.id}` : (target?.name ?? "Active Level 1");
          return jsonReply({
            requestId: parsed.requestId,
            key: parsed.key,
            verdict: "ok",
            result: {
              view: {
                kind: "View",
                documentKey: DOC_KEY,
                elementId: target?.id ?? 101,
                uniqueId: `view-${target?.id ?? 101}`,
                label,
              },
              filePath,
              byteSize: png.length,
              width: 48,
              height: 36,
              lens: { basis: "UserView", viewId: target?.id ?? 101 },
              hidden: [],
              modelRect: { minX: 0, minY: 0, maxX: 50, maxY: 40 },
              marks: [],
              refused: false,
              notDrawn: [],
            },
          });
        }
        return jsonReply({ verdict: "ok", result: {} });
      },
      mcpSessions: new Map([
        [
          "s4-remote-a",
          {
            thread: "thread-a",
            turn: randomUUID(),
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
        [
          "s4-remote-b",
          {
            thread: "thread-b",
            turn: randomUUID(),
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
    });
    const ctx = mintContext({ kind: "human", via: "cli" });
    const headers = {
      "content-type": "application/json",
      [HOST_CONTEXT_HEADER]: reveal(ctx),
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    };
    try {
      const injected = await fetch(`${host.baseUrl}/evidence/look`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "revit-view",
          documentKey: DOC_KEY,
          pngBase64: namedPng.toString("base64"),
        }),
      });
      expect(injected.status).toBe(400);

      const mcpA = await openMcpSession(host.baseUrl, { authorization: "Bearer s4-remote-a" });
      const callRawMcp = async (
        sessionId: string,
        auth: string,
        id: number,
        name: string,
        args: Record<string, unknown>,
      ) => {
        const res = await rawHttp(`${host.baseUrl}/pe/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
            authorization: auth,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status, res.text).toBe(200);
        return JSON.parse(res.text) as {
          result?: {
            isError?: boolean;
            content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          };
        };
      };

      const byNameRpc = await callRawMcp(mcpA.sessionId, "Bearer s4-remote-a", 10, "look", {
        kind: "revit-view",
        documentKey: DOC_KEY,
        viewName: "Level 1 Mechanical",
      });
      expect(byNameRpc.result?.isError, JSON.stringify(byNameRpc)).not.toBe(true);
      const byNameMeta = JSON.parse(byNameRpc.result?.content?.[0]?.text ?? "{}") as {
        id: string;
        sourceLabel: string;
        modelBounds: unknown;
      };
      expect(byNameMeta.sourceLabel).toBe("Level 1 Mechanical");
      expect(byNameMeta.modelBounds).toEqual({ minX: 0, minY: 0, maxX: 50, maxY: 40, units: "ft" });
      expect(
        Buffer.from(byNameRpc.result?.content?.[1]?.data ?? "", "base64").equals(namedPng),
      ).toBe(true);

      const byIdRpc = await callRawMcp(mcpA.sessionId, "Bearer s4-remote-a", 11, "look", {
        kind: "revit-view",
        documentKey: DOC_KEY,
        viewId: 4242,
      });
      expect(byIdRpc.result?.isError).not.toBe(true);
      expect(Buffer.from(byIdRpc.result?.content?.[1]?.data ?? "", "base64").equals(idPng)).toBe(
        true,
      );

      const activeRpc = await callRawMcp(mcpA.sessionId, "Bearer s4-remote-a", 12, "look", {
        kind: "revit-view",
        documentKey: DOC_KEY,
      });
      expect(activeRpc.result?.isError).not.toBe(true);
      expect(
        Buffer.from(activeRpc.result?.content?.[1]?.data ?? "", "base64").equals(activePng),
      ).toBe(true);

      const viewCalls = seenRequests.filter((r) => r.key === "revit.context.view-image");
      expect(viewCalls).toEqual([
        { key: "revit.context.view-image", body: { target: { name: "Level 1 Mechanical" } } },
        { key: "revit.context.view-image", body: { target: { id: 4242 } } },
        { key: "revit.context.view-image", body: {} },
      ]);

      const payload = `START_MARKER_${'Q"\\\n'.repeat(15_500)}_END_MARKER`;
      const bigRun = await mcpA.callTool("run", {
        language: "ts",
        mode: "read",
        source: `export default () => ({ payload: ${JSON.stringify(payload)} });`,
      });
      expect(bigRun.isError, bigRun.text).toBe(false);
      expect(bigRun.parsed.spilled).toBe(true);
      const spillId = String(bigRun.parsed.spillId);
      expect(spillId.length).toBeGreaterThan(10);
      expect(Number(bigRun.parsed.chars)).toBeGreaterThan(60_000);

      let offset = 0;
      let assembled = "";
      let parts = 0;
      for (;;) {
        const part = await mcpA.callTool("look", {
          kind: "spill",
          spillId,
          offset,
          limit: 15_000,
        });
        expect(part.isError, part.text).toBe(false);
        expect(part.parsed.spilled).toBeUndefined();
        assembled += String(part.parsed.content);
        parts++;
        if (part.parsed.done === true) break;
        offset = Number(part.parsed.nextOffset);
        expect(parts).toBeLessThan(20);
      }
      expect(parts).toBeGreaterThanOrEqual(4);
      const reconstructed = JSON.parse(assembled) as {
        status: string;
        result: { payload: string[] };
      };
      expect(reconstructed.status).toBe("succeeded");
      expect(reconstructed.result.payload.join("\n")).toBe(payload);

      const searched = await mcpA.callTool("look", {
        kind: "spill",
        spillId,
        match: "END_MARKER",
      });
      expect(searched.isError, searched.text).toBe(false);
      expect(Number(searched.parsed.totalMatches)).toBe(1);

      const mcpB = await openMcpSession(host.baseUrl, { authorization: "Bearer s4-remote-b" });
      const crossCaller = await mcpB.callTool("look", { kind: "spill", spillId, offset: 0 });
      expect(crossCaller.isError).toBe(true);
      expect(crossCaller.text).toMatch(/not accessible/i);
    } finally {
      retireContext(ctx);
      await host.close();
      rmSync(share, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("CenterUniqueRgb >= 8 guard and seat.windows filter", () => {
  test("rejects solid, blank-center, unwritten-sentinel, and locked captures; accepts real images", () => {
    const blackPng = encodeRgbPng(40, 40, () => [0, 0, 0]);
    const whitePng = encodeRgbPng(40, 40, () => [255, 255, 255]);
    const borderOnlyPng = encodeRgbPng(40, 40, (x, y) =>
      x < 4 || y < 4 ? [(x * 30) & 255, (y * 30) & 255, 90] : [20, 20, 20],
    );
    const sentinelPng = encodeRgbPng(40, 40, (x, y) =>
      x === 20 && y === 20
        ? [
            (UNWRITTEN_SENTINEL_RGB >> 16) & 0xff,
            (UNWRITTEN_SENTINEL_RGB >> 8) & 0xff,
            UNWRITTEN_SENTINEL_RGB & 0xff,
          ]
        : [(x * 6) & 255, (y * 6) & 255, ((x + y) * 3) & 255],
    );
    const richPng = encodeRgbPng(40, 40, (x, y) => [
      (x * 6) & 255,
      (y * 6) & 255,
      ((x + y) * 3) & 255,
    ]);

    for (const bad of [blackPng, whitePng, borderOnlyPng, sentinelPng]) {
      expect(() => assertAcceptableWindowCapture(bad, { method: "wgc" })).toThrow(
        WindowCaptureRejectedError,
      );
    }
    expect(() =>
      assertAcceptableWindowCapture(richPng, {
        isDesktopLocked: true,
        inputDesktopName: "Winlogon",
      }),
    ).toThrow(/locked/i);

    const stats = assertAcceptableWindowCapture(richPng, {
      isDesktopLocked: false,
      inputDesktopName: "Default",
      method: "wgc",
    });
    expect(stats.centerUniqueRgb).toBeGreaterThanOrEqual(8);
    expect(stats.uniqueRgb).toBeGreaterThanOrEqual(8);
    expect(stats.unwritten).toBe(0);
    expect(measurePngPixels(borderOnlyPng).centerUniqueRgb).toBe(1);
  });

  test("seat.windows filter drops cloaked, tool, owned, invisible, zero-area, and untitled windows", () => {
    const base: SeatWindowCandidate = {
      hwnd: 0x1001,
      hwndHex: "0x1001",
      pid: 4242,
      processName: "Revu",
      title: "M-101.pdf - Bluebeam Revu",
      rect: { left: 0, top: 0, right: 1200, bottom: 900 },
      visible: true,
      cloaked: false,
      cloakedFlags: 0,
      toolWindow: false,
      exStyle: 0,
      owner: 0,
    };
    const candidates: SeatWindowCandidate[] = [
      base,
      { ...base, hwnd: 0x1002, hwndHex: "0x1002", visible: false },
      {
        ...base,
        hwnd: 0x1003,
        hwndHex: "0x1003",
        rect: { left: 10, top: 10, right: 10, bottom: 100 },
      },
      { ...base, hwnd: 0x1004, hwndHex: "0x1004", cloaked: true },
      { ...base, hwnd: 0x1005, hwndHex: "0x1005", cloakedFlags: 2 },
      { ...base, hwnd: 0x1006, hwndHex: "0x1006", toolWindow: true },
      { ...base, hwnd: 0x1007, hwndHex: "0x1007", exStyle: WS_EX_TOOLWINDOW },
      { ...base, hwnd: 0x1008, hwndHex: "0x1008", owner: 0x9999 },
      { ...base, hwnd: 0x1009, hwndHex: "0x1009", title: "   " },
      { ...base, hwnd: 0x100a, hwndHex: "0x100A", processName: "Revit", title: "Snowdon.rvt" },
    ];

    const kept = filterSeatWindows(candidates);
    expect(kept.map((w) => w.hwndHex)).toEqual(["0x1001", "0x100A"]);
  });
});

describe("owner-local access enforcement on /evidence routes", () => {
  test("blocks non-owner callers from owner-local window evidence while allowing shared evidence", async () => {
    const { root, store } = await createTestFixture();
    const richPng = encodeRgbPng(48, 48, (x, y) => [
      (x * 5) & 255,
      (y * 5) & 255,
      ((x + y) * 2) & 255,
    ]);
    const blankPng = encodeRgbPng(48, 48, () => [0, 0, 0]);
    let returnBlank = false;

    const look = createEvidenceLook({
      store,
      scratchRoot: join(root, "scratch"),
      captureWindow: async () => ({
        png: returnBlank ? blankPng : richPng,
        sourceLabel: "Revu: M-101.pdf",
        method: "wgc",
        inputDesktopName: "Default",
      }),
    });

    const doorMiddleware = HttpRouter.middleware(
      (handler) =>
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const identity = yield* RequestIdentity;
          const registry = yield* DoorRegistry;
          const pathname = new URL(req.url, "http://127.0.0.1").pathname;
          const tier = registry.resolve(req.method, pathname);
          const admitted = yield* Effect.result(admitRequest(tier, identity, false));
          if (admitted._tag === "Failure") {
            return HttpServerResponse.jsonUnsafe(
              { problem: admitted.failure.problem },
              { status: admitted.failure.status },
            );
          }
          return yield* handler;
        }),
      { global: true },
    );

    const routesLayer = Layer.mergeAll(
      evidenceRoutes({
        store,
        look,
        listWindows: async () => [
          {
            hwnd: 0x2001,
            hwndHex: "0x2001",
            pid: 777,
            processName: "Revu",
            title: "M-101.pdf",
            rect: { left: 0, top: 0, right: 800, bottom: 600 },
            visible: true,
            owner: 0,
          },
        ],
      }),
      doorMiddleware,
    ).pipe(Layer.provideMerge(Layer.mergeAll(DoorRegistry.layer(), noopRunRegistry)));

    const { handler, dispose } = HttpRouter.toWebHandler(routesLayer);
    try {
      const sharedEv = await store.put({
        bytes: richPng,
        kind: "model",
        access: "shared",
        mimeType: "image/png",
        sourceLabel: "Level 1 Mechanical",
      });

      const windowLookRemote = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "window", processName: "Revu" }),
        }),
        Context.make(RequestIdentity, remoteOwnerId),
      );
      expect(windowLookRemote.status).toBe(403);

      returnBlank = true;
      const blankLookRes = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "window", processName: "Revu" }),
        }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(blankLookRes.status).toBe(422);
      expect((await blankLookRes.json()).problem).toBe("capture.blank-or-locked");
      expect(store.list({ includeOwnerLocal: true })).toHaveLength(1);

      returnBlank = false;
      const windowLookLocal = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "window", processName: "Revu" }),
        }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(windowLookLocal.status).toBe(200);
      const windowEv = (await windowLookLocal.json()) as { id: string; access: string };
      expect(windowEv.access).toBe("owner-local");

      for (const id of [localOwnerId, remoteOwnerId, readOnlyHumanId, peaWriterId]) {
        const res = await handler(
          new Request(`http://127.0.0.1/evidence/${sharedEv.id}`),
          Context.make(RequestIdentity, id),
        );
        expect(res.status).toBe(200);
        expect(Buffer.from(await res.arrayBuffer()).equals(richPng)).toBe(true);
      }
      expect(
        (
          await handler(
            new Request(`http://127.0.0.1/evidence/${sharedEv.id}`),
            Context.make(RequestIdentity, anonymousId),
          )
        ).status,
      ).toBe(401);

      const ownerLocalOk = await handler(
        new Request(`http://127.0.0.1/evidence/${windowEv.id}`),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(ownerLocalOk.status).toBe(200);
      expect(ownerLocalOk.headers.get("cache-control")).toBe("private, no-store");

      for (const blocked of [remoteOwnerId, readOnlyHumanId, peaWriterId]) {
        const res = await handler(
          new Request(`http://127.0.0.1/evidence/${windowEv.id}`),
          Context.make(RequestIdentity, blocked),
        );
        expect(res.status).toBe(403);
      }
      expect(
        (
          await handler(
            new Request(`http://127.0.0.1/evidence/${windowEv.id}`),
            Context.make(RequestIdentity, anonymousId),
          )
        ).status,
      ).toBe(401);

      const listRemote = (await (
        await handler(
          new Request("http://127.0.0.1/evidence"),
          Context.make(RequestIdentity, remoteOwnerId),
        )
      ).json()) as { evidence: Array<{ id: string }> };
      expect(listRemote.evidence.map((e) => e.id)).toEqual([sharedEv.id]);

      const listOwner = (await (
        await handler(
          new Request("http://127.0.0.1/evidence"),
          Context.make(RequestIdentity, localOwnerId),
        )
      ).json()) as { evidence: Array<{ id: string }> };
      expect(listOwner.evidence.map((e) => e.id)).toContain(windowEv.id);
      expect(listOwner.evidence.map((e) => e.id)).toContain(sharedEv.id);

      expect(
        (
          await handler(
            new Request("http://127.0.0.1/evidence/windows"),
            Context.make(RequestIdentity, remoteOwnerId),
          )
        ).status,
      ).toBe(403);
      const winListOk = await handler(
        new Request("http://127.0.0.1/evidence/windows"),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(winListOk.status).toBe(200);
      expect(((await winListOk.json()) as { windows: SeatWindowCandidate[] }).windows).toHaveLength(
        1,
      );
    } finally {
      await dispose();
    }
  });

  test("B008: listSeatWindows falls back cleanly when seat.windows RPC returns unknown method", async () => {
    const rawFallbackWindows: SeatWindowCandidate[] = [
      {
        hwnd: 0x1001,
        hwndHex: "0x1001",
        pid: 4242,
        processName: "Revit",
        title: "Snowdon Towers - Floor Plan",
        rect: { left: 0, top: 0, right: 1600, bottom: 900 },
        visible: true,
        cloakedFlags: 0,
        exStyle: 0,
        owner: 0,
      },
      {
        hwnd: 0x1002,
        hwndHex: "0x1002",
        pid: 4242,
        processName: "ApplicationFrameHost",
        title: "Cloaked Settings",
        rect: { left: 0, top: 0, right: 800, bottom: 600 },
        visible: true,
        cloakedFlags: 2,
        exStyle: 0,
        owner: 0,
      },
      {
        hwnd: 0x1003,
        hwndHex: "0x1003",
        pid: 4242,
        processName: "Revit",
        title: "Tool Palette",
        rect: { left: 10, top: 10, right: 210, bottom: 410 },
        visible: true,
        cloakedFlags: 0,
        exStyle: WS_EX_TOOLWINDOW,
        owner: 0,
      },
    ];
    let fallbackCalls = 0;
    const fallback = async () => {
      fallbackCalls += 1;
      return rawFallbackWindows;
    };

    const rpcErrorOp = {
      sendRawRpc: async () => ({
        jsonrpc: "2.0" as const,
        id: "1",
        error: {
          code: -32601,
          message: "Unknown serve RPC method 'seat.windows'.",
          retryable: false,
        },
      }),
    };
    const fromErrorReply = await listSeatWindows(rpcErrorOp, undefined, fallback);
    expect(fallbackCalls).toBe(1);
    expect(fromErrorReply.map((w) => w.hwndHex)).toEqual(["0x1001"]);

    const rpcThrowOp = {
      sendRawRpc: async () => {
        throw new Error("Unknown serve RPC method 'seat.windows'.");
      },
    };
    const fromThrownRpc = await listSeatWindows(rpcThrowOp, undefined, fallback);
    expect(fallbackCalls).toBe(2);
    expect(fromThrownRpc.map((w) => w.hwndHex)).toEqual(["0x1001"]);
  });

  test("F6/B014: POST /evidence/look refuses remote filesystem reads and rejects non-image/non-PDF secrets", async () => {
    const { root, store } = await createTestFixture();
    const secretPath = join(root, "credentials.json");
    await writeFile(secretPath, JSON.stringify({ token: "OWNER-ONLY" }));
    const fakePngPath = join(root, "credentials.png");
    await writeFile(fakePngPath, JSON.stringify({ token: "OWNER-ONLY" }));

    const look = createEvidenceLook({ store, scratchRoot: join(root, "scratch") });
    const routesLayer = evidenceRoutes({ store, look }).pipe(
      Layer.provideMerge(Layer.mergeAll(DoorRegistry.layer(), noopRunRegistry)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routesLayer);
    try {
      const remoteSecret = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: secretPath }),
        }),
        Context.make(RequestIdentity, makeIdentity({ kind: "human", via: "tailnet" }, true)),
      );
      expect(remoteSecret.status).toBe(403);

      const remotePdf = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "pdf", path: secretPath }),
        }),
        Context.make(RequestIdentity, remoteOwnerId),
      );
      expect(remotePdf.status).toBe(403);

      const remoteReadOnlyPage = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "page", url: "http://127.0.0.1:1/internal" }),
        }),
        Context.make(RequestIdentity, makeIdentity({ kind: "human", via: "tailnet" }, true)),
      );
      expect(remoteReadOnlyPage.status).toBe(403);

      const ownerJsonImage = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: secretPath }),
        }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(ownerJsonImage.status).toBe(422);
      expect((await ownerJsonImage.json()).problem).toBe("evidence.invalid-image");

      const ownerFakePng = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: fakePngPath }),
        }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(ownerFakePng.status).toBe(422);
      expect((await ownerFakePng.json()).problem).toBe("evidence.invalid-image");

      const ownerFakePdf = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "pdf", path: secretPath }),
        }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(ownerFakePdf.status).toBe(422);
      expect((await ownerFakePdf.json()).problem).toBe("evidence.invalid-pdf");

      const remoteMcpRwImage = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: secretPath }),
        }),
        Context.make(
          RequestIdentity,
          makeIdentity(
            {
              kind: "external-mcp",
              context: `t3:mcp:${"a".repeat(64)}`,
              label: "Laptop Claude",
              device: "a".repeat(64),
            },
            false,
          ),
        ),
      );
      expect(remoteMcpRwImage.status).toBe(403);

      const peaJsonImage = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: secretPath }),
        }),
        Context.make(RequestIdentity, peaWriterId),
      );
      expect(peaJsonImage.status).toBe(422);
      expect((await peaJsonImage.json()).problem).toBe("evidence.invalid-image");

      const validPngPath = join(root, "valid.png");
      await writeFile(
        validPngPath,
        encodeRgbPng(16, 16, (x, y) => [x * 16, y * 16, 128]),
      );
      const peaValidImage = await handler(
        new Request("http://127.0.0.1/evidence/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "image", path: validPngPath }),
        }),
        Context.make(RequestIdentity, peaWriterId),
      );
      expect(peaValidImage.status).toBe(200);
      expect((await peaValidImage.json()).kind).toBe("pixels");

      expect(store.list({ includeOwnerLocal: true })).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  test("B031: look({ kind: 'page', url: '/pages/<slug>/' }) renders published HTML content instead of blank SPA shell", async () => {
    const share = await mkdtemp(join(tmpdir(), "pe-b031-page-look-"));
    const webRoot = join(share, "web");
    mkdirSync(webRoot);
    await writeFile(
      join(webRoot, "index.html"),
      "<!doctype html><html><body><h1>SPA_SHELL_SENTINEL</h1><p>No Revit is running.</p></body></html>",
    );
    const host = await bootHost({
      webRoot,
      exchange: () => jsonReply({ verdict: "ok", result: {} }),
    });
    const ctx = mintContext({ kind: "human", via: "cli" });
    const headers = {
      "content-type": "application/json",
      [HOST_CONTEXT_HEADER]: reveal(ctx),
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    };
    try {
      const slug = `b031-duct-lesson-${randomUUID().slice(0, 8)}`;
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Duct Pressure Budget</title>
        <link rel="stylesheet" href="/pages/pe.css">
        <script src="/pages/pe.js"></script>
        <style>body{margin:0;padding:24px;background:#eef3fa;color:#111;font:18px system-ui}
          .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:16px}
          .card{padding:20px;border-radius:10px;color:#fff;font-weight:700}</style></head>
        <body><h1>Duct Pressure Budget</h1><p id="summary">loading</p>
          <div class="grid">
            <div class="card" style="background:#1565c0">120 ft duct<br>0.12 in. wg</div>
            <div class="card" style="background:#2e7d32">Two elbows<br>0.06 in. wg</div>
            <div class="card" style="background:#c62828">VAV allowance<br>0.25 in. wg</div>
          </div>
          <svg width="720" height="180" viewBox="0 0 720 180">
            <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#0d47a1"/><stop offset="50%" stop-color="#2e7d32"/><stop offset="100%" stop-color="#d84315"/>
            </linearGradient></defs>
            <rect x="0" y="20" width="720" height="140" rx="12" fill="url(#g)"/>
          </svg>
          <script>document.getElementById("summary").textContent = "AHU-1 Supply: 0.43 in. wg";</script>
        </body></html>`;

      const pubRes = await fetch(`${host.baseUrl}/runs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          language: "ts",
          mode: "commit",
          source: `import { place } from "@pe/sdk"; export default () => place.publishPage({ slug: ${JSON.stringify(slug)}, title: "Duct Pressure Budget", html: ${JSON.stringify(html)} });`,
        }),
      });
      expect(pubRes.status).toBe(200);
      const receipt = (await pubRes.json()) as {
        status: string;
        result: { ok: boolean; openUrl: string };
      };
      expect(receipt.status).toBe("succeeded");
      expect(receipt.result.ok).toBe(true);
      const openUrl = receipt.result.openUrl;
      expect(openUrl).toBe(`${host.baseUrl}/pages/${slug}/`);

      const browserNav = await fetch(openUrl, {
        redirect: "manual",
        headers: { accept: "text/html", "sec-fetch-dest": "document" },
      });
      expect(browserNav.status).toBe(302);

      const lookRes = await fetch(`${host.baseUrl}/evidence/look`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "page", url: openUrl, width: 800, height: 600 }),
      });
      expect(lookRes.status).toBe(200);
      const ev = (await lookRes.json()) as { id: string; url: string; kind: string };
      expect(ev.kind).toBe("pixels");

      const pngRes = await fetch(`${host.baseUrl}${ev.url}`, { headers });
      expect(pngRes.status).toBe(200);
      const pngBytes = Buffer.from(await pngRes.arrayBuffer());
      expect(measurePngPixels(pngBytes).centerUniqueRgb).toBeGreaterThanOrEqual(8);

      const direct = await capturePageUrl({
        url: openUrl,
        scratchRoot: join(share, "scratch"),
        width: 800,
        height: 600,
      });
      expect(measurePngPixels(direct.bytes).centerUniqueRgb).toBeGreaterThanOrEqual(8);
      expect(direct.text).toContain("AHU-1 Supply: 0.43 in. wg");
      expect(direct.text).not.toContain("SPA_SHELL_SENTINEL");
    } finally {
      retireContext(ctx);
      await host.close();
      rmSync(share, { recursive: true, force: true });
    }
  }, 60_000);
});
