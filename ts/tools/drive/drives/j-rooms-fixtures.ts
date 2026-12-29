import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, type GestureTarget } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { Failed, type Drive } from "../src/index.ts";

export interface PagePlan {
  view: string;
  roomSubject: string;
  roomName: string;
  reportPath?: string;
  reportFileName: string;
  reportRoomId?: string;
  expectedCfm?: number;
  oldCfm?: number;
  newCfm?: number;
}

export const REPORT_V1 = {
  title: "J-rooms synthetic v1",
  systems: [
    {
      Identifier: 31,
      Number: 1,
      Description: "AHU-1",
      CalculatedHeatingLoad: 24000,
      CalculatedCoolingSensibleLoadAverage: 18000,
    },
  ],
  rooms: [
    {
      Identifier: 1,
      Number: 101,
      Description: "Kitchen",
      SystemNumber: 1,
      CFMSupplyCooling: 120,
      CFMSupplyHeating: 150,
      CFMSupplyActual: 120,
    },
    {
      Identifier: 2,
      Number: 102,
      Description: "Hall",
      SystemNumber: 1,
      CFMSupplyCooling: 100,
      CFMSupplyHeating: 90,
      CFMSupplyActual: 100,
    },
    {
      Identifier: 3,
      Number: 103,
      Description: "Office",
      SystemNumber: 1,
      CFMSupplyCooling: 200,
      CFMSupplyHeating: 180,
      CFMSupplyActual: 200,
    },
    {
      Identifier: 4,
      Number: 104,
      Description: "Conference",
      SystemNumber: 1,
      CFMSupplyCooling: 180,
      CFMSupplyHeating: 170,
      CFMSupplyActual: 180,
    },
  ],
};

export const REPORT_V2 = {
  title: "J-rooms synthetic v2",
  systems: [
    {
      Identifier: 31,
      Number: 1,
      Description: "AHU-1",
      CalculatedHeatingLoad: 26000,
      CalculatedCoolingSensibleLoadAverage: 20500,
    },
  ],
  rooms: [
    {
      Identifier: 1,
      Number: 101,
      Description: "Kitchen",
      SystemNumber: 1,
      CFMSupplyCooling: 155,
      CFMSupplyHeating: 165,
      CFMSupplyActual: 155,
    },
    {
      Identifier: 2,
      Number: 102,
      Description: "Hall",
      SystemNumber: 1,
      CFMSupplyCooling: 130,
      CFMSupplyHeating: 110,
      CFMSupplyActual: 130,
    },
    {
      Identifier: 3,
      Number: 103,
      Description: "Office",
      SystemNumber: 1,
      CFMSupplyCooling: 240,
      CFMSupplyHeating: 210,
      CFMSupplyActual: 240,
    },
    {
      Identifier: 4,
      Number: 104,
      Description: "Conference",
      SystemNumber: 1,
      CFMSupplyCooling: 180,
      CFMSupplyHeating: 170,
      CFMSupplyActual: 180,
    },
  ],
};

const SYNTHESIZE_PS1 = `param([Parameter(Mandatory)][string]$SpecJson, [Parameter(Mandatory)][string]$OutPath)
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Run this in 32-bit Windows PowerShell (SysWOW64).' }
if (Test-Path -LiteralPath $OutPath) { Remove-Item -LiteralPath $OutPath -Force }
$spec = Get-Content -LiteralPath $SpecJson -Raw | ConvertFrom-Json
$source = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$OutPath"
$catalog = New-Object -ComObject ADOX.Catalog
$null = $catalog.Create($source)
$catalog.ActiveConnection.Close()
$conn = [Data.OleDb.OleDbConnection]::new($source)
$conn.Open()
function Exec([string]$sql) {
  $cmd = $conn.CreateCommand()
  $cmd.CommandText = $sql
  $null = $cmd.ExecuteNonQuery()
  $cmd.Dispose()
}
function Esc([string]$s) { return $s.Replace("'", "''") }
try {
  Exec "CREATE TABLE [Project] ([ProjectTitle] TEXT(80))"
  Exec ("INSERT INTO [Project] VALUES ('{0}')" -f (Esc $spec.title))
  Exec "CREATE TABLE [System] ([Identifier] INT, [Number] INT, [Description] TEXT(80), [CalculatedHeatingLoad] DOUBLE, [CalculatedCoolingSensibleLoadAverage] DOUBLE)"
  foreach ($s in $spec.systems) {
    Exec ("INSERT INTO [System] VALUES ({0}, {1}, '{2}', {3}, {4})" -f $s.Identifier, $s.Number, (Esc $s.Description), $s.CalculatedHeatingLoad, $s.CalculatedCoolingSensibleLoadAverage)
  }
  Exec "CREATE TABLE [Room] ([Identifier] INT, [Number] INT, [Description] TEXT(80), [SystemNumber] INT, [CFMSupplyCooling] DOUBLE, [CFMSupplyHeating] DOUBLE, [CFMSupplyActual] DOUBLE)"
  foreach ($r in $spec.rooms) {
    Exec ("INSERT INTO [Room] VALUES ({0}, {1}, '{2}', {3}, {4}, {5}, {6})" -f $r.Identifier, $r.Number, (Esc $r.Description), $r.SystemNumber, $r.CFMSupplyCooling, $r.CFMSupplyHeating, $r.CFMSupplyActual)
  }
} finally { $conn.Dispose() }
`;

export async function synthesizeReport(
  d: Drive,
  name: string,
  spec: Record<string, unknown>,
): Promise<string> {
  const windir = process.env.WINDIR || "C:\\Windows";
  const ps32 = join(windir, "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = join(d.root, "make-report.ps1");
  writeFileSync(script, SYNTHESIZE_PS1, "utf8");
  const specPath = join(d.root, `${name}.json`);
  writeFileSync(specPath, JSON.stringify(spec, null, 2), "utf8");
  const out = join(d.root, `${name}.r10`);
  await d.command(
    `synthesize ${name}.r10 from inline JSON`,
    [
      ps32,
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-SpecJson",
      specPath,
      "-OutPath",
      out,
    ],
    { limit: 120 },
  );
  return out;
}

export async function runBrowserStep(
  d: Drive,
  stepName: "match-and-accept" | "flagged-keep-withdraw",
  targetKey: string,
  plan: PagePlan,
): Promise<void> {
  const target = documentKeySchema.parse(targetKey);
  const limitMs = Number(process.env.E2E_WAIT_MS ?? 120_000);
  await d.step(`browser ${stepName}`, async () => {
    const browser = await d.browser();
    const runtimeErrors: string[] = [];
    try {
      const page = await browser.page();
      await page.send("Page.enable");
      await page.send("Runtime.enable");
      page.subscribe(({ method, params }) => {
        if (method === "Runtime.exceptionThrown") {
          const desc = (params as { exceptionDetails?: { exception?: { description?: string } } })
            .exceptionDetails?.exception?.description;
          runtimeErrors.push(JSON.stringify(desc ?? params));
        }
      });
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1600,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const input = gestures(page);
      const bodyText = () =>
        page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "");
      const shoot = (name: string) => input.shot(join(d.evidence, `${name}.png`));
      const wait = async (what: string, ok: () => Promise<boolean>) => {
        const deadline = Date.now() + limitMs;
        while (Date.now() < deadline) {
          if (await ok()) {
            process.stdout.write(`  PASS ${what}\n`);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        await shoot(`j-rooms-${stepName}-failed`);
        throw new Failed(`${what}. The page says: ${(await bodyText()).slice(0, 1500)}`);
      };
      const press = (what: string, at: GestureTarget) =>
        wait(what, async () => (await input.click(at)).outcome === "done");

      const url =
        d.origin +
        routeAddress("rooms").link(
          {
            view: plan.view,
            room: { kind: "ids", ids: [subjectRefCodeSchema.parse(plan.roomSubject)] },
          },
          { target },
        );
      await page.send("Page.navigate", { url });
      await wait(`${plan.roomName} details visible`, async () =>
        (await bodyText()).includes(`${plan.roomName} in the load report`),
      );

      if (stepName === "match-and-accept") {
        assert.ok(plan.reportPath && plan.reportRoomId && plan.expectedCfm != null);
        await press("focus Load report file cell", { role: "textbox", name: "Load report file" });
        await page.evaluate(() => {
          (document.activeElement as HTMLInputElement | null)?.select();
          return true;
        });
        await page.send("Input.insertText", { text: plan.reportPath });
        await input.press("Enter");
        await wait("load report rooms appear unmatched", async () =>
          (await bodyText()).includes("in the report not matched"),
        );
        const reportRoomId = plan.reportRoomId;
        const roomName = plan.roomName;
        await wait(`match ${roomName} to ${reportRoomId}`, () =>
          page.evaluate(
            ({ name, id }) => {
              const select = document.querySelector<HTMLSelectElement>(
                `select[aria-label="Add a report room to ${name}"]`,
              );
              if (!select || select.disabled) return false;
              if (![...select.options].some((o) => o.value === id)) return false;
              select.value = id;
              return select.dispatchEvent(new Event("change", { bubbles: true }));
            },
            { name: roomName, id: reportRoomId },
          ),
        );
        await press(`accept ${plan.expectedCfm} cfm for ${roomName}`, {
          role: "button",
          name: `Accept actual ${plan.expectedCfm} cfm for ${roomName}`,
        });
        await wait(`citation from ${plan.reportFileName} appears`, async () =>
          (await bodyText()).includes(`from ${plan.reportFileName}`),
        );
        assert.ok(!(await bodyText()).includes("Needs review"), "unexpected Needs review under v1");
      } else {
        assert.ok(plan.oldCfm != null && plan.newCfm != null);
        const diffText = `${plan.oldCfm} → ${plan.newCfm} cfm`;
        await wait(`Needs review shows ${diffText}`, async () => {
          const text = await bodyText();
          return text.includes("Needs review:") && text.includes(diffText);
        });
        await shoot("j-rooms-flagged");
        await press(`keep ${plan.oldCfm} cfm against ${plan.reportFileName}`, {
          role: "button",
          name: `Keep ${plan.oldCfm} cfm for ${plan.roomName} against ${plan.reportFileName}`,
        });
        await wait(`Needs review clears for ${plan.roomName} after Keep`, async () => {
          const text = await bodyText();
          return (
            !text.includes(`Keep ${plan.oldCfm} against the new report`) &&
            text.includes(`Withdraw ${plan.oldCfm}`)
          );
        });
        await press(`withdraw ${plan.oldCfm} cfm for ${plan.roomName}`, {
          role: "button",
          name: `Withdraw ${plan.oldCfm} cfm for ${plan.roomName}`,
        });
        await wait(
          `Withdraw button disappears for ${plan.roomName}`,
          async () => !(await bodyText()).includes(`Withdraw ${plan.oldCfm}`),
        );
      }
      assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join("; ")}`);
    } finally {
      await browser.close();
    }
  });
}
