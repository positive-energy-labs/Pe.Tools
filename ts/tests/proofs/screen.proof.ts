import { execFileSync } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const FIND = `
var product = System.AppDomain.CurrentDomain.GetAssemblies().Select(each => each.GetType("Pe.App.PeToolsProduct"))
  .Select(type => type?.GetProperty("Toolbar", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)?.GetValue(null))
  .FirstOrDefault(toolbar => toolbar is not null);
object? Inside(object? owner, string name) {
  const System.Reflection.BindingFlags all = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
  return owner?.GetType().GetProperty(name, all)?.GetValue(owner) ?? owner?.GetType().GetField(name, all)?.GetValue(owner);
}
var find = Inside(product, "Find");
Result(new { ready = Inside(find, "_ready") is not null, shown = Inside(Inside(find, "_frame"), "CanvasVisible") is true });`;

const PRESS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Mouse {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint Size, Tick; }
  [DllImport("user32")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32")] static extern bool GetLastInputInfo(ref Input input);
  [DllImport("user32")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
  public static uint IdleMs() { var last = new Input { Size = 8 }; GetLastInputInfo(ref last); return unchecked((uint)Environment.TickCount - last.Tick); }
  public static void Click(int x, int y, uint pid) {
    Point before; uint owner; GetCursorPos(out before);
    GetWindowThreadProcessId(WindowFromPoint(new Point { X = x, Y = y }), out owner);
    if (owner != pid) throw new Exception("Not pressed: process " + owner + " owns that point, not Revit " + pid + ".");
    SetCursorPos(x, y); mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(150); SetCursorPos(before.X, before.Y);
  }
}
'@
[void][Mouse]::SetProcessDpiAwarenessContext([IntPtr](-4))
$process = [int]$env:REVIT_PID
$window = [Windows.Automation.AutomationElement]::FromHandle((Get-Process -Id $process).MainWindowHandle)
function Find([string]$kind, [string]$name) {
  $type = [Windows.Automation.ControlType]::$kind
  $all = $window.FindAll('Descendants', (New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty, $type)))
  $found = @($all | Where-Object { ($_.Current.Name -replace '\\s+', ' ').Trim() -eq $name -and -not $_.Current.IsOffscreen })
  if ($found.Count -ne 1) { throw "$($found.Count) $kind named '$name'. Seen: $(($all | ForEach-Object { $_.Current.Name }) -join ' | ')" }
  $found[0]
}
$tab = Find 'TabItem' $env:TAB
$tab.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
Start-Sleep -Milliseconds 500
$box = (Find 'Button' 'One Find').Current.BoundingRectangle
"One Find is at $box"
$until = (Get-Date).AddSeconds(60)
while ([Mouse]::IdleMs() -lt 3000) {
  if ((Get-Date) -gt $until) { throw 'Not pressed: a person is using this computer.' }
  Start-Sleep -Milliseconds 200
}
[Mouse]::Click([int]($box.X + $box.Width / 2), [int]($box.Y + $box.Height / 2), $process)
'pressed'
`;

test(
  "One Find opens when its ribbon button is pressed, and the Revit window can be captured",
  withRevit(
    { year: 2026, model: "snowdon-26", screen: true, host: { web: true } },
    async ({ revit, script, evidence, signal }) => {
      const { client, pid } = revit;
      const look = () => script<{ ready: boolean; shown: boolean }>(FIND);
      const capture = async (name: string) => {
        const outputPath = join(evidence, name);
        const shot = await client.seatCapture({ pid, outputPath, preferWgc: true }, signal);
        expect(shot, shot.error ?? shot.unavailableReason ?? "").toMatchObject({ ok: true, pid });
        expect(statSync(outputPath).size).toBeGreaterThan(20_000);
      };
      await expect.poll(look).toEqual({ ready: true, shown: false });
      await capture("before.png");
      const lease = await client.seatAcquire({ holder: "proof", ttlSeconds: 120, targetPid: pid });
      try {
        await client.seatFocus({ pid, leaseId: lease.leaseId }, signal);
        const file = join(evidence, "press.ps1");
        writeFileSync(file, PRESS);
        const said = execFileSync(
          "powershell",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file],
          { encoding: "utf8", env: { ...process.env, REVIT_PID: String(pid), TAB: "PE TOOLS" } },
        );
        console.log(said);
      } finally {
        await client.seatRelease(lease.leaseId);
      }
      await expect.poll(look, { timeout: 20_000 }).toEqual({ ready: true, shown: true });
      await capture("one-find.png");
    },
  ),
);
