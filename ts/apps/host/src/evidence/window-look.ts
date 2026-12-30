import { PNG } from "pngjs";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { RevitOperatorService } from "../local/revit-transport.ts";

export const WS_EX_TOOLWINDOW = 0x00000080;
export const UNWRITTEN_SENTINEL_RGB = 0x731392;
const MIN_UNIQUE_RGB = 8;

const int = z.number().int();
const winSchema = z.looseObject({
  hwnd: int,
  hwndHex: z.string().min(1),
  pid: int.positive(),
  processName: z.string(),
  title: z.string(),
  rect: z.object({ left: int, top: int, right: int, bottom: int }),
  visible: z.boolean(),
  cloakedFlags: int.optional(),
  cloaked: z.boolean().optional(),
  exStyle: int.optional(),
  toolWindow: z.boolean().optional(),
  owner: int,
});
export type SeatWindowCandidate = z.infer<typeof winSchema>;

export class WindowCaptureRejectedError extends Error {
  readonly problem: string;
  constructor(problem: string, message: string) {
    super(message);
    this.problem = problem;
  }
}

const reject = (problem: string, message: string): never => {
  throw new WindowCaptureRejectedError(problem, message);
};

export const filterSeatWindows = (windows: readonly SeatWindowCandidate[]) =>
  windows.filter(
    (w) =>
      w.visible &&
      Math.max(0, w.rect.right - w.rect.left) * Math.max(0, w.rect.bottom - w.rect.top) > 0 &&
      !w.cloaked &&
      !(w.cloakedFlags ?? 0) &&
      !w.toolWindow &&
      !((w.exStyle ?? 0) & WS_EX_TOOLWINDOW) &&
      w.owner === 0 &&
      w.title.trim().length > 0,
  );

export async function listSeatWindows(
  op: Pick<RevitOperatorService, "sendRawRpc"> | undefined,
  signal?: AbortSignal,
) {
  if (!op) reject("capture.sdk-unavailable", "SDK operator unavailable.");
  const reply = await op!.sendRawRpc("seat.windows", {}, { signal });
  if (reply.error)
    reject("capture.windows-unavailable", reply.error.message || "seat.windows unavailable.");
  const parsed = z.object({ windows: z.array(winSchema) }).safeParse(reply.result);
  return parsed.success
    ? filterSeatWindows(parsed.data.windows)
    : reject("capture.windows-invalid", "Invalid seat.windows reply.");
}

export function measurePngPixels(pngBytes: Uint8Array) {
  let png: PNG;
  try {
    png = PNG.sync.read(Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength));
  } catch {
    reject("capture.invalid-png", "Window capture did not return a valid PNG.");
  }
  const { width, height, data } = png!;
  const colors = new Set<number>();
  const center = new Set<number>();
  let [black, white, unwritten] = [0, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const rgb = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
      colors.add(rgb);
      if (rgb === 0) black++;
      else if (rgb === 0xffffff) white++;
      else if (rgb === UNWRITTEN_SENTINEL_RGB) unwritten++;
      if (
        y >= Math.floor(height / 3) &&
        y < (height * 3) >> 2 &&
        x >= width >> 2 &&
        x < (width * 3) >> 2
      )
        center.add(rgb);
    }
  return {
    width,
    height,
    totalPixels: width * height,
    uniqueRgb: colors.size,
    centerUniqueRgb: center.size,
    black,
    white,
    unwritten,
  };
}

export function assertAcceptableWindowCapture(
  pngBytes: Uint8Array,
  ctx?: { isDesktopLocked?: boolean; inputDesktopName?: string; method?: string },
) {
  if (
    ctx?.isDesktopLocked ||
    (ctx?.inputDesktopName && ctx.inputDesktopName.toLowerCase() !== "default")
  )
    reject(
      "capture.desktop-locked",
      `Window capture refused: desktop locked (${ctx.inputDesktopName ?? "locked"}).`,
    );
  const s = measurePngPixels(pngBytes);
  if (
    s.totalPixels <= 0 ||
    s.uniqueRgb < MIN_UNIQUE_RGB ||
    s.centerUniqueRgb < MIN_UNIQUE_RGB ||
    s.unwritten > 0 ||
    Math.max(s.white, s.black) >= s.totalPixels * 0.995
  )
    reject(
      "capture.blank-or-locked",
      `Window capture refused as blank or locked (uniqueRgb=${s.uniqueRgb}, centerUniqueRgb=${s.centerUniqueRgb}, unwritten=${s.unwritten}).`,
    );
  return s;
}

export async function captureDesktopWindow(
  op: RevitOperatorService | undefined,
  t: { pid?: number; hwndHex?: string; processName?: string; title?: string; preferWgc?: boolean },
  signal?: AbortSignal,
) {
  if (!op)
    reject("capture.sdk-unavailable", "Window capture requires a live desktop SDK operator.");
  const status = await op!.seatStatus(signal).catch(() => null);
  if (status?.isDesktopLocked || status?.probes?.isDesktopLocked)
    reject(
      "capture.desktop-locked",
      `Window capture refused: desktop locked (${status.probes?.inputDesktopName ?? "locked"}).`,
    );
  let { pid, hwndHex } = t;
  let sourceLabel = t.title ?? t.processName ?? t.hwndHex ?? "window";
  if (!pid) {
    const match = (await listSeatWindows(op!, signal)).find(
      (w) =>
        (!hwndHex || w.hwndHex.toLowerCase() === hwndHex.toLowerCase()) &&
        (!t.processName || w.processName.toLowerCase() === t.processName.toLowerCase()) &&
        (!t.title || w.title.toLowerCase().includes(t.title.toLowerCase())),
    );
    if (!match) reject("capture.window-not-found", "No visible, uncloaked desktop window matched.");
    ({ pid, hwndHex } = match!);
    sourceLabel = `${match!.processName}: ${match!.title}`;
  }
  const shot = await op!.seatCapture(
    { pid: pid!, hwndHex: hwndHex ?? null, preferWgc: t.preferWgc ?? true },
    signal,
  );
  if (!shot.ok)
    reject(shot.unavailableReason ?? "capture.sdk-refused", shot.error ?? "SDK refused capture.");
  const png = shot.pngBase64
    ? Buffer.from(shot.pngBase64, "base64")
    : shot.outputPath
      ? await readFile(shot.outputPath)
      : reject("capture.png-unavailable", "SDK returned no PNG bytes.");
  return { png, sourceLabel, inputDesktopName: status?.probes?.inputDesktopName };
}
