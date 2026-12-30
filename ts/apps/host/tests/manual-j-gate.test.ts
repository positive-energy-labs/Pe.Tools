import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@pe/host-core";
import {
  CALCULATED_MARK,
  houseChoice,
  isManualJEnabled,
  LOADS_CALCULATED,
  MANUAL_J_DISABLED,
  MANUAL_J_OPT_IN_ENV,
} from "@pe/loads/contract/calculated-loads";
import { IMPORTED_MARK } from "@pe/loads/contract/imported-report";
import { buildCapabilities } from "@pe/product-catalog/capability-rows";
import { settingOwner, settingOwnerNames } from "@pe/product-catalog/contracts";
import { afterEach, expect, test } from "vite-plus/test";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house as twoRooms } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { bootRooms, reportBytes, reportRow, reportSystem } from "./rooms-house-world.ts";
import { bootSizing, id } from "./sizing-world.ts";

const originalEnv = process.env[MANUAL_J_OPT_IN_ENV];
afterEach(() => {
  if (originalEnv === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
  else process.env[MANUAL_J_OPT_IN_ENV] = originalEnv;
});

const house = {
  ...twoRooms,
  systems: twoRooms.systems.map((system) => ({ ...system, id: "31", name: "AHU-1" })),
  zones: twoRooms.zones.map((zone) => ({ ...zone, systemId: "31" })),
  ventilation: [],
};

test("Manual J is hidden transitively across catalog, settings, runtime dispatch, Rooms loads, and Sizing units until opted in", async () => {
  delete process.env[MANUAL_J_OPT_IN_ENV];
  expect(isManualJEnabled()).toBe(false);
  expect(settingOwner("loads")).toBeUndefined();
  expect(settingOwnerNames()).not.toContain("loads");
  expect(
    buildCapabilities({ ops: [], routes: [], packages: [], skills: [] }, () => "0").some(
      (row) => row.key === `op:${LOADS_CALCULATED}` || row.key === LOADS_CALCULATED,
    ),
  ).toBe(false);

  const rooms = await bootRooms({
    plans: [{ view: "view-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen"] }],
  });
  try {
    const file = (name: string, content: unknown) => {
      const path = join(rooms.isolatedRoot, name);
      writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
      return path;
    };
    const firm = join(rooms.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
    mkdirSync(firm, { recursive: true });
    const tablesPath = file("tables.json", tables);
    writeFileSync(join(firm, "loads.json"), JSON.stringify({ manualJTables: tablesPath }));
    const housePath = file("house.json", house);
    await rooms.chooseReport(
      file("made-up.r10", reportBytes([reportRow(1, "Kitchen", 120, 100)], [reportSystem(31, 1)])),
    );
    const source = { fileName: "house.json", sha256: sha256Hex(readFileSync(housePath)) };
    await rooms.act("decisions.record", { decision: houseChoice(source, housePath), saw: [] });

    const call = await rooms.call(LOADS_CALCULATED, { path: housePath });
    expect(call.status).toBe(403);
    expect(call.text).toContain(MANUAL_J_DISABLED);

    const consumed = await rooms.consume(LOADS_CALCULATED);
    expect(consumed).toEqual({ ok: false, reason: MANUAL_J_DISABLED });

    const writeSetting = await rooms.act("settings.tiers.write", {
      owner: "loads",
      tier: "firm",
      path: ["manualJTables"],
      value: tablesPath,
      expectedSha256: sha256Hex(readFileSync(join(firm, "loads.json"))),
    });
    expect(writeSetting).not.toMatchObject({ state: "succeeded" });

    expect(await rooms.value("rooms.loads")).toMatchObject({
      imported: { mark: IMPORTED_MARK },
      calculated: null,
    });

    process.env[MANUAL_J_OPT_IN_ENV] = "1";
    expect(isManualJEnabled()).toBe(true);
    expect(settingOwner("loads")).toBeDefined();
    expect(settingOwnerNames()).toContain("loads");
    expect((await rooms.call(LOADS_CALCULATED, { path: housePath })).status).toBe(200);
    expect(await rooms.value("rooms.loads")).toMatchObject({
      imported: { mark: IMPORTED_MARK },
      calculated: { mark: CALCULATED_MARK, error: null },
    });
  } finally {
    await rooms.close();
  }

  delete process.env[MANUAL_J_OPT_IN_ENV];
  const sizing = await bootSizing({
    placed: [{ id: "unit-a", mark: "AHU-1", family: "Made Up Air Handler" }],
  });
  try {
    const firm = join(sizing.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
    mkdirSync(firm, { recursive: true });
    writeFileSync(
      join(firm, "loads.json"),
      JSON.stringify({ manualJTables: sizing.file("t.json", JSON.stringify(tables)) }),
    );
    const housePath = sizing.file("house.json", JSON.stringify(house));
    const source = { fileName: "house.json", sha256: sha256Hex(readFileSync(housePath)) };
    await sizing.act("decisions.record", { decision: houseChoice(source, housePath), saw: [] });
    await sizing.match("AHU-1", [id(31)]);
    const unit = await sizing.unit("AHU-1");
    expect(unit.calculated).toBeNull();
  } finally {
    await sizing.close();
  }
}, 90_000);
