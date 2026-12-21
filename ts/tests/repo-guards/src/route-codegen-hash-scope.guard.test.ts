/**
 * C# launch rows (`PeRoutes.generated.cs`) derive from the route declarations (`route-links-cs.ts`),
 * and stay outside the C# op catalog digest (`ops-catalog-hash.ts`) so a route edit moves no digest.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vite-plus/test";
import { hashedSources } from "../../../packages/host-contracts/scripts/ops-catalog-hash.ts";
import {
  renderRoutesCs,
  ROUTES_CS,
} from "../../../packages/host-contracts/scripts/route-links-cs.ts";
import { routeAt } from "../../../apps/web/src/navigation/model.ts";
import { routeAddress, routeKeys, routeViewRoutes } from "@pe/host-contracts/agent";
import { appRouteByKey, appRouteByPath } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";

const repo = resolve(import.meta.dirname, "../../../..");

test("the checked launch and web addresses agree with the declared route identities", () => {
  expect(readFileSync(ROUTES_CS, "utf8").replaceAll("\r\n", "\n")).toBe(renderRoutesCs());
  expect(new Set(routeKeys.map((key) => routeAddress(key).path)).size).toBe(routeKeys.length);
  for (const key of routeKeys) expect(routeAt(routeAddress(key).path)).toBe(key);
  for (const row of routeManifest) {
    expect(appRouteByKey(row.key)?.path).toBe(routeAddress(row.key).path);
    expect(appRouteByPath(row.path)?.key).toBe(row.key);
    for (const satellite of row.satellites) expect(routeAt(satellite.to)).toBeNull();
  }
  expect(routeAt("/pea")).toBe("chat");
  expect(appRouteByKey("pea")).toBeUndefined();
  expect(routeAt("/session-admin")).toBe("session-admin");
  expect(appRouteByKey("session-admin")).toBeUndefined();
  expect(routeViewRoutes).not.toContain("session-admin");
});

// The frame mounts a path with no manifest entry in Pea's dock and again in the (hidden) tool
// sheet (`frame/r4.tsx`): two WebGL contexts for a picture. Every web file route is declared,
// except One Find's bare overlay, which the root draws outside the frame.
test("every web file route the frame mounts has a manifest entry", () => {
  const tree = readFileSync(join(repo, "ts/apps/web/src/routeTree.gen.ts"), "utf8");
  const paths = new Set([...tree.matchAll(/fullPath: "([^"]+)"/g)].map((match) => match[1]!));
  const undeclared = [...paths].filter((path) => path !== "/find" && !appRouteByPath(path));
  expect(paths.size).toBeGreaterThan(10);
  expect(undeclared).toEqual([]);
});

test("route-links-cs owns the C# launch rows: its check goes red when they are stale", () => {
  const scratch = mkdtempSync(join(tmpdir(), "route-codegen-"));
  const preload = join(scratch, "stale-cs.mjs");
  writeFileSync(
    preload,
    [
      `import fs from "node:fs";`,
      `import { syncBuiltinESMExports } from "node:module";`,
      `import { resolve } from "node:path";`,
      `const target = resolve(${JSON.stringify(ROUTES_CS)});`,
      `const read = fs.readFileSync;`,
      `fs.readFileSync = (path, ...rest) =>`,
      `  typeof path === "string" && resolve(path) === target ? "// stale" : read(path, ...rest);`,
      `syncBuiltinESMExports();`,
    ].join("\n"),
  );
  try {
    const run = spawnSync(process.execPath, ["scripts/route-links-cs.ts", "--check"], {
      cwd: resolve(repo, "ts/packages/host-contracts"),
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` },
    });
    const stderr = run.stderr.replaceAll("\r\n", "\n");
    expect(run.status, stderr).not.toBe(0);
    expect(stderr).toContain("PeRoutes.generated.cs is stale");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 60_000);

test("PeRoutes.generated.cs stays outside the op catalog source digest", () => {
  const hashed = new Set(hashedSources());
  const written = [relative(repo, ROUTES_CS).replaceAll("\\", "/")];
  expect(hashed.size, "the hash scope lists no C# source").toBeGreaterThan(100);
  expect(written.filter((path) => hashed.has(path))).toEqual([]);
});
