import { expect, test } from "vite-plus/test";
import type { DocumentKey } from "./document-key.ts";
import {
  bindFile,
  bindWork,
  fileAddressSchema,
  parseWorkKey,
  routeNeeds,
  workKey,
  workKeySchema,
  type FileAddress,
  type WorkKey,
} from "./route-state.ts";
import { podMemberFile, podsRouteState, settingsRouteState } from "./settings.ts";
import { cell, product } from "./product.ts";

const doc = "C:/Projects/Tower A.rvt" as DocumentKey;
const file = (home: FileAddress["home"], path: string): WorkKey => bindFile({ home, path });

test("every file home kind and a document round-trip through workKey and parseWorkKey", () => {
  const refs: WorkKey[] = [
    bindWork("fans", doc),
    // A document key is opaque: it may itself hold the separator.
    bindWork("fans", "x/document:y" as DocumentKey),
    file("user", "Settings/fans.json"),
    file("firm", "Settings/ducts.json"),
    file("project:tower-a_2", "Settings/rooms.json"),
    file("pod:mech-pack", "members/fan-defaults.json"),
  ];
  for (const ref of refs) {
    const key = workKey(ref);
    expect(parseWorkKey(key)).toEqual(ref);
    expect(workKey(parseWorkKey(key)!)).toBe(key);
  }
  expect(workKey(refs[0]!)).toBe(`fans/document:${doc}`);
  expect(workKey(refs[5]!)).toBe("file:pod:mech-pack/members/fan-defaults.json");
});

test("document Work keeps the spelling document Work stores under", () => {
  expect(workKey(bindWork("fans", doc))).toBe(`fans/document:${doc}`);
});

test("a file is one Work whatever surface opened it: its route follows from its home", () => {
  expect(bindFile({ home: "pod:mech-pack", path: "a.json" }).route).toBe("pods");
  for (const home of ["user", "firm", "project:tower"] as const)
    expect(bindFile({ home, path: "Settings/fans.json" }).route).toBe("settings");
  // A route that disagrees with the home is refused, not ignored.
  expect(
    workKeySchema.safeParse({
      binding: "file",
      route: "settings",
      file: { home: "pod:mech-pack", path: "a.json" },
    }).success,
  ).toBe(false);
});

test("parseWorkKey refuses keys it did not mint", () => {
  for (const key of [
    "",
    "fans",
    "fans/target:",
    "fans/workspace:abc",
    "/document:x",
    "fans/document:",
    "fa:ns/document:x",
    "file:",
    "file:user",
    "file:user/",
    "file:nowhere/Settings/a.json",
    "file:pod:pages/a.json",
    "file:project:/Settings/a.json",
    "file:user/Settings/../a.json",
    "file:user/Settings//a.json",
    "file:user/Settings/a%2Fb.json",
    "file:user/Settings/a\\b.json",
    "file:user/settings/a.json",
  ])
    expect(parseWorkKey(key), key).toBeNull();
});

test("FileAddress admits only home-relative, non-traversing paths", () => {
  const ok = (home: string, path: string) => fileAddressSchema.safeParse({ home, path }).success;
  expect(ok("user", "Settings/b.json")).toBe(true);
  expect(ok("firm", "Settings/a.json")).toBe(true);
  expect(ok("project:p1", "Settings/a.json")).toBe(true);
  expect(ok("pod:mech-pack", "a.json")).toBe(true);
  expect(ok("pod:mech-pack", "settings/a/b.json")).toBe(true);
  expect(ok("pod:pages", "a.json")).toBe(false);
  expect(ok("pod:Mech", "a.json")).toBe(false);
  expect(ok("project:a/b", "Settings/a.json")).toBe(false);
  expect(ok("host", "Settings/a.json")).toBe(false);
  for (const path of ["", "/a.json", "a/", "../a.json", "a/./b", "a//b", "a%2Fb", "a\\b", "C:a"])
    expect(ok("pod:mech-pack", path), path).toBe(false);
  // A home's file Work is one `Settings/<owner>.json`, its folder spelled as the contract names it:
  // NTFS folds case, so `settings/` would be a second key for the same file.
  for (const path of [
    "a.json",
    "settings/a.json",
    "SETTINGS/a.json",
    "Settings/a/b.json",
    "Settings/a",
  ])
    expect(ok("user", path), path).toBe(false);
  expect(fileAddressSchema.safeParse({ home: "user", path: "a", extra: 1 }).success).toBe(false);
});

test("a project id is as coarse as an NTFS folder: lowercase, never ending in a dot", () => {
  const ok = (id: string) =>
    fileAddressSchema.safeParse({ home: `project:${id}`, path: "Settings/a.json" }).success;
  for (const id of ["tower", "tower-a_2", "t", "0", "tower.v2", "a".repeat(128)])
    expect(ok(id), id).toBe(true);
  for (const id of ["Tower", "TOWER", "tower.", "t.", ".tower", "-tower", "", "a".repeat(129)])
    expect(ok(id), id).toBe(false);
});

test("Work has no host or named-workspace binding", () => {
  expect(workKeySchema.safeParse(bindWork("fans", doc)).success).toBe(true);
  expect(workKeySchema.safeParse({ binding: "host", route: "fans", target: null }).success).toBe(
    false,
  );
  expect(
    workKeySchema.safeParse({ binding: "workspace", route: "fans", target: null, work: "w" })
      .success,
  ).toBe(false);
  expect(
    workKeySchema.safeParse({ binding: "document", route: "fans", target: null }).success,
  ).toBe(false);
});

test("a route names its scope kind, so doc-free rules no longer key on the route name", () => {
  for (const spec of [podsRouteState, settingsRouteState]) {
    expect(spec.scopeKind).toBe("file");
    expect(routeNeeds(spec)).toBe("nothing");
  }
  expect(routeNeeds({ scopeKind: "document" })).toBe("document");
  const declared = product({
    id: "probe",
    says: "Probe.",
    homes: {},
    cells: { note: cell({ kind: "number" }, "route") },
    readings: {},
    commands: {},
    routes: {},
    preflights: [],
  });
  expect(declared.work.scopeKind).toBe("document");
  expect(routeNeeds(declared.work)).toBe("document");
});

test("a pod member is a pod-home file", () => {
  const address = podMemberFile({ pod: "mech-pack", path: "members/fan.json" });
  expect(address).toEqual({ home: "pod:mech-pack", path: "members/fan.json" });
  expect(workKey(bindFile(address))).toBe("file:pod:mech-pack/members/fan.json");
});
