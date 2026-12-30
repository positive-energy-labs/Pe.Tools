import { execHostFile } from "@pe/host-internal/host-child";
import { readFile } from "node:fs/promises";
import { PNG } from "pngjs";
import { z } from "zod";
import type { RevitOperatorService } from "../local/revit-transport.ts";

export const WS_EX_TOOLWINDOW = 0x00000080;
export const UNWRITTEN_SENTINEL_RGB = 0x731392;
const MIN_UNIQUE_RGB = 8;
const PS_ENUM_WINDOWS = `$s='using System;using System.Text;using System.Runtime.InteropServices;public static class PeWin{public delegate bool E(IntPtr h,IntPtr l);[StructLayout(LayoutKind.Sequential)]public struct R{public int Left,Top,Right,Bottom;}[DllImport("user32.dll")]public static extern bool EnumWindows(E c,IntPtr l);[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);[DllImport("user32.dll")]public static extern int GetWindowLong(IntPtr h,int i);[DllImport("user32.dll")]public static extern IntPtr GetWindow(IntPtr h,uint c);[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out R r);[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder b,int n);[DllImport("user32.dll")]public static extern int GetWindowTextLength(IntPtr h);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);[DllImport("dwmapi.dll")]public static extern int DwmGetWindowAttribute(IntPtr h,int a,out int v,int z);}';Add-Type -TypeDefinition $s -EA Stop;$o=New-Object System.Collections.Generic.List[object];[void][PeWin]::EnumWindows([PeWin+E]{param($h,$l);$n=[PeWin]::GetWindowTextLength($h);$b=New-Object System.Text.StringBuilder($n+1);if($n-gt 0){[void][PeWin]::GetWindowText($h,$b,$b.Capacity)};$r=New-Object PeWin+R;[void][PeWin]::GetWindowRect($h,[ref]$r);$c=0;[void][PeWin]::DwmGetWindowAttribute($h,14,[ref]$c,4);$p=[uint32]0;[void][PeWin]::GetWindowThreadProcessId($h,[ref]$p);$pn='';try{$pn=(Get-Process -Id $p -EA Stop).ProcessName}catch{};$i=$h.ToInt64();$o.Add([pscustomobject]@{hwnd=$i;hwndHex=('0x{0:x}'-f$i);pid=[int]$p;processName=$pn;title=$b.ToString();rect=@{left=$r.Left;top=$r.Top;right=$r.Right;bottom=$r.Bottom};visible=[PeWin]::IsWindowVisible($h);cloakedFlags=$c;exStyle=[PeWin]::GetWindowLong($h,-20);owner=[PeWin]::GetWindow($h,4).ToInt64()});$true},[IntPtr]::Zero);ConvertTo-Json -InputObject @($o) -Depth 4 -Compress`;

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
export type WindowsFallbackEnumerator = (
  signal?: AbortSignal,
) => Promise<readonly SeatWindowCandidate[]>;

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
const isUnknownWindowsRpc = (msg: string) =>
  /unknown serve rpc method|method not found|seat\.windows/i.test(msg);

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

async function enumerateWindowsNative(
  signal?: AbortSignal,
): Promise<readonly SeatWindowCandidate[]> {
  if (process.platform !== "win32")
    reject("capture.windows-unavailable", "Native desktop window enumeration requires Windows.");
  const { stdout } = await execHostFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", PS_ENUM_WINDOWS],
    { signal, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const raw: unknown = JSON.parse(trimmed);
  return (Array.isArray(raw) ? raw : [raw]).flatMap((e) => {
    const parsed = winSchema.safeParse(e);
    return parsed.success ? [parsed.data] : [];
  });
}

export async function listSeatWindows(
  op: Pick<RevitOperatorService, "sendRawRpc"> | undefined,
  signal?: AbortSignal,
  fallback: WindowsFallbackEnumerator | undefined = process.platform === "win32"
    ? enumerateWindowsNative
    : undefined,
) {
  if (!op)
    return fallback
      ? filterSeatWindows(await fallback(signal))
      : reject("capture.sdk-unavailable", "SDK operator unavailable.");
  let err: string | null = null;
  let result: unknown;
  try {
    const reply = await op.sendRawRpc("seat.windows", {}, { signal });
    if (reply.error) err = reply.error.message || "seat.windows unavailable.";
    else result = reply.result;
  } catch (e) {
    err = e instanceof Error ? e.message : String(e);
  }
  if (err !== null)
    return fallback && isUnknownWindowsRpc(err)
      ? filterSeatWindows(await fallback(signal))
      : reject("capture.windows-unavailable", err);
  const parsed = z.object({ windows: z.array(winSchema) }).safeParse(result);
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
  const [colors, center] = [new Set<number>(), new Set<number>()];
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
  fallback?: WindowsFallbackEnumerator,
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
    const match = (await listSeatWindows(op!, signal, fallback)).find(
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
