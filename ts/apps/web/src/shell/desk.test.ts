import { expect, test } from "vite-plus/test";
import { canonicalPlace, routeAddress } from "@pe/agent-contracts";
import { faced, faceOf } from "./desk";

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
  const fans = routeAddress("fans");
  const checked = canonicalPlace("fans", `${fans.path}?facing=tutorial`, fans.path);
  expect(checked.ok && new URL(checked.link, "http://x").searchParams.has("facing")).toBe(false);
});
