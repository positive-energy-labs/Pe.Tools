import { expect, test } from "vite-plus/test";
import { canonicalPlace } from "@pe/agent-contracts";
import { openerAt } from "./route-address.test-support";
import { faced, faceOf, isDown, putDown, reachOf } from "./desk";

const at = (query: string) => new URLSearchParams(query);

test("a face is the window key's value, and the tool is its absence", () => {
  expect(faceOf(at(""))).toBe("tool");
  expect(faceOf(at("facing=tutorial"))).toBe("tutorial");
  expect(faceOf(at("facing=settings"))).toBe("settings");
  expect(faceOf(at("facing=tool"))).toBe("tool");
  expect(faceOf(at("facing=anything"))).toBe("tool");
});

test("pressing a face shows it, pressing the shown face returns to the tool, and other keys stay", () => {
  const search = at("stage=inputs&target=project%3Ax");
  const tutorial = faced(search, "tutorial");
  expect(String(tutorial)).toBe("stage=inputs&target=project%3Ax&facing=tutorial");
  expect(String(faced(tutorial, "settings"))).toBe(
    "stage=inputs&target=project%3Ax&facing=settings",
  );
  expect(String(faced(tutorial, "tutorial"))).toBe("stage=inputs&target=project%3Ax");
});

test("a face never reaches a stored Place", () => {
  const checked = canonicalPlace("versions", openerAt("versions", at("facing=tutorial")));
  expect(checked.ok && Object.hasOwn(checked.fields, "facing")).toBe(false);
});

test("putting the tool down is one window key, and picking it up removes only that key", () => {
  const search = at("section=pea&facing=tutorial");
  const down = putDown(search, true);
  expect(isDown(down)).toBe(true);
  expect(String(down)).toBe("section=pea&facing=tutorial&desk=whole");
  expect(String(putDown(down, false))).toBe("section=pea&facing=tutorial");
  expect(isDown(at("desk=rail"))).toBe(false);
  const checked = canonicalPlace("settings", openerAt("settings", down));
  expect(checked.ok && Object.hasOwn(checked.fields, "desk")).toBe(false);
});

test("no tool, or the tool put down, is the whole desk; otherwise the sidebar fold decides", () => {
  for (const wide of [true, false]) {
    expect(reachOf({ tool: false, down: false, wide })).toBe("whole");
    expect(reachOf({ tool: true, down: true, wide })).toBe("whole");
  }
  expect(reachOf({ tool: true, down: false, wide: true })).toBe("sidebar");
  expect(reachOf({ tool: true, down: false, wide: false })).toBe("rail");
});
