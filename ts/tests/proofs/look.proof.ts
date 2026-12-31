import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" } as const;

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly pixels: Uint8Array;
}

function decodePng(buf: Buffer): DecodedPng {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) throw Error("Invalid PNG header");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Buffer[] = [];
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6))
    throw Error(`Unsupported PNG format bitDepth=${bitDepth} colorType=${colorType}`);
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idats));
  const pixels = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[src + x]!;
      const left = x >= channels ? pixels[dst + x - channels]! : 0;
      const up = y > 0 ? pixels[dst - stride + x]! : 0;
      const upLeft = x >= channels && y > 0 ? pixels[dst - stride + x - channels]! : 0;
      let out = val;
      if (filter === 1) out = (val + left) & 0xff;
      else if (filter === 2) out = (val + up) & 0xff;
      else if (filter === 3) out = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paeth(left, up, upLeft)) & 0xff;
      pixels[dst + x] = out;
    }
  }
  return { width, height, channels, pixels };
}

function countBrightRed(png: DecodedPng): number {
  let red = 0;
  for (let i = 0; i < png.pixels.length; i += png.channels) {
    if (png.pixels[i]! > 220 && png.pixels[i + 1]! < 40 && png.pixels[i + 2]! < 40) red++;
  }
  return red;
}

function countChangedPixels(a: DecodedPng, b: DecodedPng): number {
  if (a.width !== b.width || a.height !== b.height) return -1;
  let changed = 0;
  for (let p = 0; p < a.width * a.height; p++) {
    const ia = p * a.channels;
    const ib = p * b.channels;
    if (
      Math.abs(a.pixels[ia]! - b.pixels[ib]!) +
        Math.abs(a.pixels[ia + 1]! - b.pixels[ib + 1]!) +
        Math.abs(a.pixels[ia + 2]! - b.pixels[ib + 2]!) >
      30
    ) {
      changed++;
    }
  }
  return changed;
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const PICK_PLAN = `
var plans = new FilteredElementCollector(doc)
  .OfClass(typeof(ViewPlan))
  .Cast<ViewPlan>()
  .Where(v => !v.IsTemplate && v.CanBePrinted && v.ViewType == ViewType.FloorPlan)
  .OrderBy(v => v.CropBoxActive ? 1 : 0)
  .ThenBy(v => v.Name, StringComparer.Ordinal)
  .ToList();
var view = plans.FirstOrDefault() ?? throw new InvalidOperationException("No floor plan view found.");
Result(new {
  id = view.Id.Value(),
  name = view.Name,
  cropBoxActive = view.CropBoxActive,
});`;

const ADD_RED_REGION = `
var viewId = new ElementId(Arg<long>("viewId"));
var view = (ViewPlan)doc.GetElement(viewId);
XYZ pMin, pMax;
if (view.CropBoxActive) {
  var cb = view.CropBox;
  pMin = cb.Transform.OfPoint(cb.Min);
  pMax = cb.Transform.OfPoint(cb.Max);
} else {
  var boxes = new FilteredElementCollector(doc, view.Id)
    .WhereElementIsNotElementType()
    .Select(e => e.get_BoundingBox(view))
    .Where(b => b is not null)
    .ToList();
  pMin = new XYZ(boxes.Min(b => b!.Min.X), boxes.Min(b => b!.Min.Y), 0);
  pMax = new XYZ(boxes.Max(b => b!.Max.X), boxes.Max(b => b!.Max.Y), 0);
}
double minX = Math.Min(pMin.X, pMax.X), maxX = Math.Max(pMin.X, pMax.X);
double minY = Math.Min(pMin.Y, pMax.Y), maxY = Math.Max(pMin.Y, pMax.Y);
double cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5;
double hw = Math.Max(2.0, (maxX - minX) * 0.22);
double hh = Math.Max(2.0, (maxY - minY) * 0.22);
var z = view.GenLevel?.Elevation ?? 0.0;
var p0 = new XYZ(cx - hw, cy - hh, z);
var p1 = new XYZ(cx + hw, cy - hh, z);
var p2 = new XYZ(cx + hw, cy + hh, z);
var p3 = new XYZ(cx - hw, cy + hh, z);
var loop = new CurveLoop();
loop.Append(Line.CreateBound(p0, p1));
loop.Append(Line.CreateBound(p1, p2));
loop.Append(Line.CreateBound(p2, p3));
loop.Append(Line.CreateBound(p3, p0));
var solidPattern = new FilteredElementCollector(doc)
  .OfClass(typeof(FillPatternElement))
  .Cast<FillPatternElement>()
  .First(fp => fp.GetFillPattern().IsSolidFill);
var baseType = new FilteredElementCollector(doc)
  .OfClass(typeof(FilledRegionType))
  .Cast<FilledRegionType>()
  .First();
using var tx = new Transaction(doc, "S4 proof red marker");
tx.Start();
if (view.ViewTemplateId != ElementId.InvalidElementId) view.ViewTemplateId = ElementId.InvalidElementId;
var detailCatId = new ElementId(BuiltInCategory.OST_DetailComponents);
if (view.CanCategoryBeHidden(detailCatId)) view.SetCategoryHidden(detailCatId, false);
var redType = (FilledRegionType)baseType.Duplicate("S4 Proof Red Solid");
redType.ForegroundPatternId = solidPattern.Id;
redType.ForegroundPatternColor = new Color(255, 0, 0);
redType.IsMasking = true;
var region = FilledRegion.Create(doc, redType.Id, view.Id, new List<CurveLoop> { loop });
var ogs = new OverrideGraphicSettings();
ogs.SetSurfaceForegroundPatternId(solidPattern.Id);
ogs.SetSurfaceForegroundPatternColor(new Color(255, 0, 0));
ogs.SetSurfaceForegroundPatternVisible(true);
view.SetElementOverrides(region.Id, ogs);
tx.Commit();
Result(new { regionId = region.Id.Value(), widthFt = hw * 2, heightFt = hh * 2 });`;

const INDEPENDENT_EXPORT = `
var viewId = new ElementId(Arg<long>("viewId"));
var outDir = Arg<string>("outDir");
var baseName = Arg<string>("baseName");
System.IO.Directory.CreateDirectory(outDir);
var requested = System.IO.Path.Combine(outDir, baseName + ".png");
var options = new ImageExportOptions {
  ZoomType = ZoomFitType.FitToPage,
  PixelSize = 1500,
  ImageResolution = ImageResolution.DPI_150,
  FitDirection = FitDirectionType.Horizontal,
  ExportRange = ExportRange.SetOfViews,
  HLRandWFViewsFileType = ImageFileType.PNG,
  ShadowViewsFileType = ImageFileType.PNG,
  FilePath = requested,
};
options.SetViewsAndSheets(new List<ElementId> { viewId });
doc.ExportImage(options);
var exported = System.IO.Directory.GetFiles(outDir, baseName + "*.png")
  .OrderByDescending(System.IO.File.GetLastWriteTimeUtc)
  .First();
Result(new { path = exported });`;

async function openLoopbackMcp(baseUrl: string, signal: AbortSignal) {
  const endpoint = new URL("/pe/mcp", baseUrl).href;
  const initRes = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "s4-live-proof", version: "1.0.0" },
      },
    }),
  });
  const initText = await initRes.text();
  expect(initRes.status, initText).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();

  let nextId = 2;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(endpoint, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const raw = await res.text();
    expect(res.status, raw).toBe(200);
    const rpc = JSON.parse(raw) as {
      result?: {
        isError?: boolean;
        content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      };
      error?: unknown;
    };
    expect(rpc.error, raw).toBeUndefined();
    const content = rpc.result?.content ?? [];
    const text = content.find((c) => c.type === "text")?.text ?? "";
    const image = content.find((c) => c.type === "image");
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return {
      isError: Boolean(rpc.result?.isError || parsed.isError),
      text,
      parsed,
      image: image?.data
        ? { bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType }
        : null,
    };
  };
  return { callTool };
}

test(
  "S4: /pe/mcp look captures a live changed Revit view by name and id matching independent ExportImage, and retrieves a 60,000-char spilled result whole via tools",
  withRevit(want, async ({ host, doc, script, evidence, signal }) => {
    const mcp = await openLoopbackMcp(host.url, signal);
    const view = await script<{ id: number; name: string; cropBoxActive: boolean }>(PICK_PLAN);
    console.log("S4 target view:", view);

    const beforeRes = await mcp.callTool("look", {
      kind: "revit-view",
      documentKey: doc.key,
      viewName: view.name,
    });
    expect(beforeRes.isError, beforeRes.text).toBe(false);
    expect(beforeRes.image).not.toBeNull();
    const beforePng = beforeRes.image!.bytes;
    writeFileSync(join(evidence, "before-look.png"), beforePng);
    const beforeDecoded = decodePng(beforePng);
    const beforeRed = countBrightRed(beforeDecoded);

    const edit = await script<{ regionId: number; widthFt: number; heightFt: number }>(
      ADD_RED_REGION,
      { input: { viewId: view.id } },
    );
    console.log("S4 visible edit:", edit);

    const afterByName = await mcp.callTool("look", {
      kind: "revit-view",
      documentKey: doc.key,
      viewName: view.name,
    });
    expect(afterByName.isError, afterByName.text).toBe(false);
    expect(afterByName.image).not.toBeNull();
    const afterNamePng = afterByName.image!.bytes;
    writeFileSync(join(evidence, "after-look-by-name.png"), afterNamePng);

    const afterById = await mcp.callTool("look", {
      kind: "revit-view",
      documentKey: doc.key,
      viewId: view.id,
    });
    expect(afterById.isError, afterById.text).toBe(false);
    expect(afterById.image).not.toBeNull();
    const afterIdPng = afterById.image!.bytes;
    writeFileSync(join(evidence, "after-look-by-id.png"), afterIdPng);

    const independent = await script<{ path: string }>(INDEPENDENT_EXPORT, {
      input: { viewId: view.id, outDir: evidence, baseName: "after-script-export" },
    });
    const scriptPng = readFileSync(independent.path);

    const afterNameDecoded = decodePng(afterNamePng);
    const scriptDecoded = decodePng(scriptPng);
    const afterRed = countBrightRed(afterNameDecoded);
    const scriptRed = countBrightRed(scriptDecoded);
    const changedPixels = countChangedPixels(beforeDecoded, afterNameDecoded);
    console.log("S4 image comparison:", {
      beforeSha: sha256(beforePng),
      afterNameSha: sha256(afterNamePng),
      afterIdSha: sha256(afterIdPng),
      scriptSha: sha256(scriptPng),
      beforeDims: [beforeDecoded.width, beforeDecoded.height],
      afterDims: [afterNameDecoded.width, afterNameDecoded.height],
      scriptDims: [scriptDecoded.width, scriptDecoded.height],
      beforeRed,
      afterRed,
      scriptRed,
      changedPixels,
    });

    expect(sha256(afterNamePng)).toBe(sha256(afterIdPng));
    expect(sha256(afterNamePng)).not.toBe(sha256(beforePng));
    expect(afterRed - beforeRed).toBeGreaterThan(5_000);
    expect(scriptRed).toBeGreaterThan(5_000);
    if (changedPixels >= 0) expect(changedPixels).toBeGreaterThan(5_000);
    if (!view.cropBoxActive) {
      expect(sha256(afterNamePng)).toBe(sha256(scriptPng));
    }

    const evListRes = await host.fetch("/evidence");
    expect(evListRes.status).toBe(200);
    const evList = (await evListRes.json()) as { evidence: Array<{ id: string; sha256: string }> };
    const afterId = String(afterByName.parsed.id);
    expect(evList.evidence.some((e) => e.id === afterId && e.sha256 === sha256(afterNamePng))).toBe(
      true,
    );

    const evBytesRes = await host.fetch(`/evidence/${encodeURIComponent(afterId)}`);
    expect(evBytesRes.status).toBe(200);
    expect(Buffer.from(await evBytesRes.arrayBuffer()).equals(afterNamePng)).toBe(true);

    const injectedRes = await host.fetch("/evidence/look", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "revit-view",
        documentKey: doc.key,
        pngBase64: afterNamePng.toString("base64"),
      }),
    });
    expect(injectedRes.status).toBe(400);

    const payload = `START_S4_60K_${'A"B\\C\n'.repeat(10_500)}_END_S4_60K`;
    expect(payload.length).toBeGreaterThan(60_000);
    const bigRun = await mcp.callTool("run", {
      language: "ts",
      mode: "read",
      source: `export default () => ({ payload: ${JSON.stringify(payload)} });`,
    });
    expect(bigRun.isError, bigRun.text).toBe(false);
    expect(bigRun.parsed.spilled).toBe(true);
    const spillId = String(bigRun.parsed.spillId);
    expect(Number(bigRun.parsed.chars)).toBeGreaterThan(60_000);

    let offset = 0;
    let assembled = "";
    let chunks = 0;
    for (;;) {
      const part = await mcp.callTool("look", {
        kind: "spill",
        spillId,
        offset,
        limit: 15_000,
      });
      expect(part.isError, part.text).toBe(false);
      expect(part.parsed.spilled).toBeUndefined();
      expect(part.text.length).toBeLessThanOrEqual(20_000);
      assembled += String(part.parsed.content);
      chunks++;
      if (part.parsed.done === true) break;
      offset = Number(part.parsed.nextOffset);
      expect(chunks).toBeLessThan(20);
    }
    const parsedSpill = JSON.parse(assembled) as { status: string; result: { payload: string[] } };
    expect(parsedSpill.status).toBe("succeeded");
    expect(parsedSpill.result.payload.join("\n")).toBe(payload);

    const matched = await mcp.callTool("look", {
      kind: "spill",
      spillId,
      match: "END_S4_60K",
    });
    expect(matched.isError, matched.text).toBe(false);
    expect(Number(matched.parsed.totalMatches)).toBe(1);
    console.log("S4 spill proof:", { spillId, chunks, assembledChars: assembled.length });
  }),
);
