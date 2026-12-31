import { gestures, openBrowser } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import {
  CALCULATED_MARK,
  houseChoice,
  MANUAL_J_OPT_IN_ENV,
  NO_TABLES,
} from "@pe/loads/contract/calculated-loads";
import { IMPORTED_MARK } from "@pe/loads/contract/imported-report";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house as madeUpHouse } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootRooms, reportBytes, reportRow, reportSystem } from "./rooms-house-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/rooms-report-changes");
const VIEW = "plan-1";
const MODEL = "C:/models/Hospital.rvt";
const L_SHAPE = [
  [100, 50],
  [124, 50],
  [124, 58],
  [110, 58],
  [110, 66],
  [100, 66],
];

test("Chromium: Rooms and Takeoffs draw each room's shape, Report changes lists what a revised report changed, and calculated loads never pass for imported ones", async () => {
  const prevManualJ = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  try {
    const owner = JSON.parse(readFileSync(join(webClient, "pe-web-build.json"), "utf8"));
    expect(owner.service, `Build @pe/web for this checkout first (${webClient})`).toBe(
      resolveDesktopHostConfig().serviceName,
    );
    mkdirSync(shots, { recursive: true });
    const host = await bootRooms({
      documentPath: MODEL,
      webRoot: webClient,
      plans: [
        { view: VIEW, level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall", "Study"] },
      ],
      native: {
        "takeoffs.candidates": () => ({
          regions: ["North wing", "South wing"].map((name, index) => ({
            elementId: 11 + index,
            typeName: name,
            view: "Level 1",
            viewUniqueId: VIEW,
            color: "10,20,30",
            sqft: 280,
            uniqueId: `region-${index}`,
            blob: "",
            loops: [L_SHAPE.map(([x, y]) => (index ? [y, x] : [x, y]))],
          })),
        }),
        "takeoffs.snapshot": () => ({
          reading: { at: MODEL, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
          snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {}, unreadable: [] },
        }),
      },
    });
    const file = (name: string, content: string) => {
      const path = join(host.isolatedRoot, name);
      writeFileSync(path, content);
      return path;
    };
    const report = (rows: object[]) =>
      host.chooseReport(
        file("made-up.r10", reportBytes(rows, [reportSystem(31, 1), reportSystem(32, 2)])),
      );
    const browser = await openBrowser({ mode: "headless" });
    let failed: (() => Promise<void>) | undefined;
    try {
      await report([
        reportRow(1, "Kitchen", 120, 150),
        reportRow(2, "Hall", 40, 30),
        reportRow(3, "Attic", 15, 10),
      ]);
      for (const [name, n] of [
        ["Kitchen", 1],
        ["Hall", 2],
      ] as const) {
        const room = async () => (await host.house()).rooms.find((row) => row.name === name)!;
        const { subject, matchSaw } = await room();
        await host.act("rooms.match", {
          room: subject,
          parts: [{ id: `name:["${n}"]` }],
          saw: matchSaw,
        });
        const { offer, cfmSaw } = await room();
        await host.act("rooms.accept-cfm", {
          room: subject,
          report: (await host.house()).report.sha256,
          cfm: offer!.CFMSupplyActual,
          saw: cfmSaw,
        });
      }
      await report([
        reportRow(1, "Kitchen", 135, 150, 2),
        reportRow(2, "Hallway", 40, 30),
        reportRow(4, "Loft", 60, 55),
      ]);
      const path = file("made-up-house.json", JSON.stringify({ ...madeUpHouse, ventilation: [] }));
      const source = { fileName: "made-up-house.json", sha256: sha256Hex(readFileSync(path)) };
      await host.act("decisions.record", { decision: houseChoice(source, path), saw: [] });

      const page = await browser.page();
      await page.send("Page.enable");
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1600,
        height: 1200,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const shoot = async (name: string) => {
        const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
          data: string;
        };
        writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
      };
      failed = () => shoot("failed");
      const input = gestures(page);
      const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
      const says = (words: string) => expect.poll(text).toContain(words);
      const cells = (label: string) =>
        page.evaluate(
          (name) =>
            [
              ...document.querySelectorAll(`[role=grid][aria-label^="${name}"] > div > [role=row]`),
            ].map((row) => [...row.children].map((cell) => cell.textContent)),
          label,
        );
      const shapes = (label: string) =>
        page.evaluate(
          (name) =>
            [
              ...document.querySelectorAll(
                `[role=grid][aria-label="${name}"] svg[data-room-shape]`,
              ),
            ].map((svg) => {
              const [box, shape] = [svg, svg.querySelector("path")!].map((el) =>
                el.getBoundingClientRect(),
              );
              const inside =
                shape!.left >= box!.left - 1 &&
                shape!.right <= box!.right + 1 &&
                shape!.top >= box!.top - 1 &&
                shape!.bottom <= box!.bottom + 1;
              return { inside, wide: shape!.width > shape!.height, drawn: shape!.height > 8 };
            }),
          label,
        );
      const open = (url: string) => page.send("Page.navigate", { url: host.baseUrl + url });

      await open(routeAddress("rooms").link({ view: VIEW }, { target: DOC_KEY }));
      await expect
        .poll(() => shapes("Rooms of the house"))
        .toEqual(Array(3).fill({ inside: true, wide: true, drawn: true }));
      await shoot("1-rooms-shapes");
      const showReport = async () => {
        const name = "report changes (4) · calculated loads";
        await expect
          .poll(() => input.click({ role: "radio", name }))
          .toMatchObject({ outcome: "done" });
      };
      await showReport();
      await says("Report changes up to made-up.r10");
      await says("1 added, 1 removed");
      expect(await cells("Changes since made-up.r10")).toEqual([
        ["101 Kitchen", "cooling airflow", "120 cfm", "135 cfm", "Kitchen · needs review"],
        ["101 Kitchen", "actual airflow", "120 cfm", "135 cfm", "Kitchen · needs review"],
        ["101 Kitchen", "system", "1 AHU-1", "2 AHU-2", "Kitchen · needs review"],
        ["102 Hallway", "renamed", "102 Hall", "102 Hallway", "Hall · needs review"],
        ["103 Attic", "removed", "in the report", "—", "not matched"],
        ["104 Loft", "added", "—", "in the report", "not matched"],
      ]);
      await says(NO_TABLES);
      await shoot("2-report-changes-no-tables");

      const settings = join(host.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
      mkdirSync(settings, { recursive: true });
      writeFileSync(
        join(settings, "loads.json"),
        JSON.stringify({ manualJTables: file("made-up-tables.json", JSON.stringify(tables)) }),
      );
      await open(routeAddress("rooms").link({ view: VIEW }, { target: DOC_KEY }));
      await showReport();
      await says("made-up-house.json");
      await expect.poll(text).not.toContain(NO_TABLES);
      const badges = await page.evaluate(
        (marks) =>
          marks.map((mark) => {
            const side = document.querySelector<HTMLElement>(`section[aria-label="${mark}"]`)!;
            const chip = side.querySelector("p > span")!;
            const { borderStyle, color } = getComputedStyle(chip);
            const { left } = side.getBoundingClientRect();
            return { says: chip.textContent, borderStyle, color, left, rows: side.innerText };
          }),
        [IMPORTED_MARK, CALCULATED_MARK],
      );
      const [imported, calculated] = badges;
      expect([imported!.says, calculated!.says]).toEqual([IMPORTED_MARK, CALCULATED_MARK]);
      expect([imported!.borderStyle, calculated!.borderStyle]).toEqual(["solid", "dashed"]);
      expect(imported!.color).not.toBe(calculated!.color);
      expect(imported!.left).toBeLessThan(calculated!.left);
      expect(imported!.rows).toContain("24,000");
      expect(calculated!.rows).not.toContain("24,000");
      await shoot("3-imported-beside-calculated");

      await input.press("Escape");
      await expect.poll(async () => (await shapes("Rooms of the house")).length).toBe(3);

      await open(routeAddress("takeoffs").link({ views: [VIEW] }, { target: DOC_KEY }));
      await expect
        .poll(() => shapes("Regions on the chosen plans"))
        .toEqual([
          { inside: true, wide: true, drawn: true },
          { inside: true, wide: false, drawn: true },
        ]);
      await shoot("4-takeoffs-shapes");
    } catch (error) {
      await failed?.();
      throw error;
    } finally {
      await browser.close();
      await host.close();
    }
  } finally {
    if (prevManualJ === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prevManualJ;
  }
}, 120_000);
