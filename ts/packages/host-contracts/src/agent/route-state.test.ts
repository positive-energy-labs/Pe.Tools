import { expect, test } from "vite-plus/test";
import type { DocumentKey } from "./document-key.ts";
import {
  fileAddressSchema,
  parseWorkKey,
  routeNeeds,
  routeScopeKind,
  workKey,
  workScopeSchema,
  type FileAddress,
  type WorkRef,
} from "./route-state.ts";
import { podMemberFile, settingsRouteState } from "./settings.ts";
import { cell, product } from "./product.ts";

const doc = "C:/Projects/Tower A.rvt" as DocumentKey;
const file = (home: FileAddress["home"], path: string): WorkRef => ({
  scope: { kind: "file", file: { home, path } },
});

test("every file home kind and a document round-trip through workKey and parseWorkKey", () => {
  const refs: WorkRef[] = [
    { route: "fans", scope: { kind: "document", document: doc } },
    // A document key is opaque: it may itself hold the separator.
    { route: "fans", scope: { kind: "document", document: "x/document:y" as DocumentKey } },
    file("user", "settings/fans.json"),
    file("firm", "standards/ducts.json"),
    file("project:tower-a_2", "schedules/rooms.json"),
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

test("document Work keeps the spelling legacy document Work stores under", () => {
  expect(workKey({ route: "fans", scope: { kind: "document", document: doc } })).toBe(
    workKey({ binding: "document", route: "fans", target: doc }),
  );
});

test("a file is one Work whatever route opened it", () => {
  const ref = file("pod:mech-pack", "a.json");
  // The file arm has no route to disagree about; a stray one is refused, not ignored.
  expect(() => workKey({ ...ref, route: "pods" } as unknown as WorkRef)).toThrow();
  expect(parseWorkKey(workKey(ref))).not.toHaveProperty("route");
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
    "file:nowhere/a.json",
    "file:pod:pages/a.json",
    "file:project:/a.json",
    "file:user/../a.json",
    "file:user//a.json",
    "file:user/a%2Fb.json",
    "file:user/a\\b.json",
  ])
    expect(parseWorkKey(key), key).toBeNull();
});

test("FileAddress admits only home-relative, non-traversing paths", () => {
  const ok = (home: string, path: string) => fileAddressSchema.safeParse({ home, path }).success;
  expect(ok("user", "a/b.json")).toBe(true);
  expect(ok("firm", "a.json")).toBe(true);
  expect(ok("project:p1", "a.json")).toBe(true);
  expect(ok("pod:mech-pack", "a.json")).toBe(true);
  expect(ok("pod:pages", "a.json")).toBe(false);
  expect(ok("pod:Mech", "a.json")).toBe(false);
  expect(ok("project:a/b", "a.json")).toBe(false);
  expect(ok("host", "a.json")).toBe(false);
  for (const path of ["", "/a.json", "a/", "../a.json", "a/./b", "a//b", "a%2Fb", "a\\b", "C:a"])
    expect(ok("user", path), path).toBe(false);
  expect(fileAddressSchema.safeParse({ home: "user", path: "a", extra: 1 }).success).toBe(false);
});

test("a project id is as coarse as an NTFS folder: lowercase, never ending in a dot", () => {
  const ok = (id: string) =>
    fileAddressSchema.safeParse({ home: `project:${id}`, path: "a.json" }).success;
  for (const id of ["tower", "tower-a_2", "t", "0", "tower.v2", "a".repeat(128)])
    expect(ok(id), id).toBe(true);
  for (const id of ["Tower", "TOWER", "tower.", "t.", ".tower", "-tower", "", "a".repeat(129)])
    expect(ok(id), id).toBe(false);
});

test("WorkScope has no host or named-workspace arm", () => {
  expect(workScopeSchema.safeParse({ kind: "document", document: doc }).success).toBe(true);
  expect(workScopeSchema.safeParse({ kind: "host" }).success).toBe(false);
  expect(workScopeSchema.safeParse({ kind: "workspace", work: "w" }).success).toBe(false);
  expect(workScopeSchema.safeParse({ kind: "document", document: null }).success).toBe(false);
});

test("a route names its scope kind, so doc-free rules no longer key on the route name", () => {
  expect(settingsRouteState.scopeKind).toBe("file");
  expect(routeNeeds(settingsRouteState)).toBe("nothing");
  expect(routeScopeKind({})).toBe("document");
  expect(routeNeeds({})).toBe("document");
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
  expect(workKey({ scope: { kind: "file", file: address } })).toBe(
    "file:pod:mech-pack/members/fan.json",
  );
});
