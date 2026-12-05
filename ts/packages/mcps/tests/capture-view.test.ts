import { createHash } from "node:crypto";
import { documentKeySchema, type CaptureReceipt } from "@pe/agent-contracts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createCaptureViewTool } from "../src/shared/capture-view.ts";
import { toContent } from "../src/server.ts";
import type { HostRpcCaller } from "../src/shared/host-rpc-caller.ts";

const host = "http://host.test";
const png = (label: string) => {
  const bytes = Buffer.from(`png:${label}`);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha, url: `/captures/${sha}.png` };
};
const view = (label: string, extra: object = {}) => {
  const image = png(label);
  const capture: CaptureReceipt = {
    id: `capture-${label}`,
    sha: image.sha,
    at: "2026-12-04T00:00:00Z",
    origin: "agent",
    document: {},
    view: {},
    focus: null,
    registration: null,
    marks: [],
    byteSize: image.bytes.length,
    url: image.url,
  };
  return {
    image,
    response: {
      view: { kind: "View", documentKey: "doc", elementId: 7, uniqueId: "u", label },
      byteSize: image.bytes.length,
      width: 1500,
      height: 900,
      lens: { basis: "UserView", viewId: 7 },
      hidden: [],
      marks: [],
      notDrawn: [],
      refused: false,
      imageUrl: image.url,
      capture,
      ...extra,
    },
  };
};

const serve = (...images: ReturnType<typeof png>[]) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const hit = images.find((image) => String(input).endsWith(image.url));
      return hit
        ? new Response(hit.bytes, { headers: { "content-type": "image/png" } })
        : new Response("missing", { status: 404 });
    }),
  );

const tool = (...responses: object[]) => {
  const callOperation = vi.fn<HostRpcCaller["callOperation"]>();
  for (const response of responses) {
    callOperation.mockResolvedValueOnce({
      ok: true,
      key: "revit.context.view-image",
      elapsedMs: 0,
      response,
    });
  }
  return {
    callOperation,
    capture: createCaptureViewTool(async () => ({ hostBaseUrl: host, callOperation })),
  };
};

const input = { documentKey: documentKeySchema.parse("doc"), marginPercent: 8, pixelSize: 1500 };

afterEach(() => vi.unstubAllGlobals());

// Mutant: route a focus to any other key (the deleted SessionWrite twin) and this goes red.
test("a focused capture is the read: same op, same request, nothing committed", async () => {
  const placed = view("Level 1");
  serve(placed.image);
  const { callOperation, capture } = tool(placed.response);
  const result = await capture.execute(
    { ...input, target: { id: 7 }, focus: { elementIds: [11, 12] } },
    {},
  );
  expect(callOperation).toHaveBeenCalledTimes(1);
  expect(callOperation).toHaveBeenCalledWith("revit.context.view-image", {
    target: { id: 7 },
    focus: { elementIds: [11, 12] },
    marginPercent: 8,
    pixelSize: 1500,
  });
  expect(result).toMatchObject({ mediaType: "image/png" });
  expect(JSON.stringify(result)).not.toMatch(/restore|undone/i);
});

// Mutant: drop the second read for the sheet and the answer names one capture, not two.
test("a sheet placement answers in two parts: the placed view for detail, its sheet for placement", async () => {
  const placed = view("Level 1", {
    sheet: { kind: "Sheet", documentKey: "doc", elementId: 99, uniqueId: "s", label: "A101" },
    sheetNumber: "A101",
  });
  const sheet = view("A101 - Plans", { registrationRefusal: "NoCrop" });
  serve(placed.image, sheet.image);
  const { callOperation, capture } = tool(placed.response, sheet.response);
  const result = await capture.execute({ ...input, target: { id: 500 } }, {});
  expect(callOperation).toHaveBeenNthCalledWith(2, "revit.context.view-image", {
    target: { id: 99 },
    marginPercent: 8,
    pixelSize: 1500,
  });
  const { content } = toContent(capture, result);
  const text = content.find((part) => part.type === "text")?.text;
  expect(text).toContain(`${host}${placed.image.url}`);
  expect(text).toContain(`${host}${sheet.image.url}`);
  expect(text).toMatch(/placement/i);
  expect(content.filter((part) => part.type === "image")).toHaveLength(2);
});

test("a request excluded by the current phase reports the reason without fetching an image", async () => {
  const excluded = view("Earlier phase", {
    refused: true,
    byteSize: 0,
    width: 0,
    height: 0,
    notDrawn: [{ elementId: 11, reasons: ["PhaseHidden"] }],
    capture: null,
    imageUrl: null,
  }).response;
  serve();
  const { callOperation, capture } = tool(excluded);
  const result = await capture.execute({ ...input, focus: { elementIds: [11] } }, {});
  expect(callOperation).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    isError: true,
    text: expect.stringContaining("11: PhaseHidden"),
  });
  expect(fetch).not.toHaveBeenCalled();
});

test("an unavailable sheet PNG leaves the placed-view detail readable", async () => {
  const placed = view("Level 1", {
    sheet: { kind: "Sheet", documentKey: "doc", elementId: 99, uniqueId: "s", label: "A101" },
  });
  const sheet = view("A101 - Plans");
  serve(placed.image);
  const { capture } = tool(placed.response, sheet.response);
  const result = await capture.execute({ ...input, target: { id: 500 } }, {});
  const { content } = toContent(capture, result);
  expect(content.filter((part) => part.type === "image")).toHaveLength(1);
  expect(result).toMatchObject({ text: expect.stringContaining("Image not delivered") });
});

test("capture_view says a named view is answered natively and an unframed 3D pose is scene work", () => {
  const { capture } = tool();
  expect(capture.description).toMatch(/read-only|changes nothing/i);
  expect(capture.description).toContain("revit.detail.space-scene");
  expect(capture.description).not.toMatch(/temporary (crop|phase|view state)|restore|undo/i);
});
