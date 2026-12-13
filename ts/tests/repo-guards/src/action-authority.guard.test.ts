import type { Writer } from "@pe/host-core/identity";
import type { RouteWorkspace } from "../../../packages/runtime/src/route-workspace.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, expectTypeOf, test } from "vite-plus/test";

const packages = resolve(import.meta.dirname, "../../../packages");

test("raw Work reads stay inside route-workspace internals", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
  const offenders = paths.flatMap((path) => {
    if (
      !/\.tsx?$/.test(path) ||
      /\.test[.-]|\/tests\//.test(path) ||
      path === "packages/runtime/src/route-workspace.ts" ||
      !existsSync(resolve(root, path))
    )
      return [];
    const source = readFileSync(resolve(root, path), "utf8");
    return [...source.matchAll(/\.\s*readRaw\s*\(/g)].map(
      (match) => `${path}:${source.slice(0, match.index).split("\n").length}`,
    );
  });
  expect(offenders).toEqual([]);
});

test("Host Do owns capability admission with no product-catalog admission or private-origin binder", () => {
  const root = resolve(import.meta.dirname, "../../..");
  expect(existsSync(resolve(packages, "product-catalog/src/node/admission.ts"))).toBe(false);
  const catalogPkg = JSON.parse(
    readFileSync(resolve(packages, "product-catalog/package.json"), "utf8"),
  ) as { exports?: Record<string, unknown> };
  expect(catalogPkg.exports?.["./node/admission"]).toBeUndefined();

  const clientFiles = ["mcps", "product-catalog"].flatMap((name) =>
    readdirSync(resolve(packages, name, "src"), { recursive: true })
      .map((file) => `${name}/src/${String(file).replaceAll("\\", "/")}`)
      .filter((path) => path.endsWith(".ts")),
  );
  const clientOwners = clientFiles.flatMap((path) =>
    [
      ...readFileSync(resolve(packages, path), "utf8").matchAll(
        /\bfunction runCapability\b|\bfrom\s+["']@pe\/product-catalog\/node\/admission["']/g,
      ),
    ].map(() => path),
  );
  expect(clientOwners).toEqual([]);

  const hostCapabilityAct = readFileSync(resolve(root, "apps/host/src/capability-act.ts"), "utf8");
  expect(hostCapabilityAct).toMatch(/export\s+async\s+function\s+actCapability\b/);

  const hostSrcFiles = readdirSync(resolve(root, "apps/host/src"), { recursive: true })
    .map((file) => `apps/host/src/${String(file).replaceAll("\\", "/")}`)
    .filter((path) => /\.tsx?$/.test(path));
  const privateOriginOffenders = hostSrcFiles.flatMap((path) => {
    const source = readFileSync(resolve(root, path), "utf8");
    return [...source.matchAll(/\bbindHostOrigin\b|\*\.pe\.invalid/g)].map(
      (match) => `${path}:${source.slice(0, match.index).split("\n").length}`,
    );
  });
  expect(privateOriginOffenders).toEqual([]);
});

test("the Work door uses the core Writer for every document mutation", () => {
  expectTypeOf<Parameters<RouteWorkspace["write"]>[2]>().toEqualTypeOf<Writer>();
  expectTypeOf<Parameters<RouteWorkspace["publish"]>[2]>().toEqualTypeOf<Writer>();
  expectTypeOf<Parameters<RouteWorkspace["start"]>[2]>().toEqualTypeOf<Writer>();
  expectTypeOf<Parameters<RouteWorkspace["step"]>[1]>().toEqualTypeOf<Writer>();
});

test("native evidence mint stays private inside I/O functions (P29-CONTRACT.md V3-A, P57)", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const publicNativeEvidence = readFileSync(
    resolve(root, "packages/host-internal/src/native-evidence.ts"),
    "utf8",
  );
  expect(publicNativeEvidence).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:mint|combine|seal)/,
  );

  // Deleted v2 cross-module mint API and pre-cutover native-wire/sdk-bridge-transport/action-journal must stay deleted.
  expect(existsSync(resolve(root, "apps/host/src/native-evidence-seal.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/sdk-bridge-transport.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/native-wire.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/action-journal.ts"))).toBe(false);

  const coreFleet = readFileSync(
    resolve(root, "packages/host-core/src/fleet/revit-fleet.ts"),
    "utf8",
  );
  expect(coreFleet).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:decodeBridgeWireReply|mint|combine|seal)\b/,
  );
  const desktopTransport = readFileSync(
    resolve(root, "apps/host/src/local/revit-transport.ts"),
    "utf8",
  );
  expect(desktopTransport).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:decodeBridgeWireReply|mint|combine|seal)\b/,
  );

  const files = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "tests"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter((p) => /\.[cm]?tsx?$/.test(p) && existsSync(resolve(root, p)));

  const offenders: string[] = [];
  for (const path of files) {
    const absPath = resolve(root, path);
    const isGuardSelf = path === "tests/repo-guards/src/action-authority.guard.test.ts";
    const source = readFileSync(absPath, "utf8");

    // Ban deleted cross-module mint names and injectable SdkReceiptReader across production code.
    const isProduction =
      (path.startsWith("apps/") || path.startsWith("packages/")) &&
      !/\.test[.-]|\/tests\//.test(path);
    if (!isGuardSelf) {
      const banned = isProduction
        ? /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence|SdkReceiptReader|settleLateBridgeTerminal)\b/g
        : /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence)\b/g;
      for (const m of source.matchAll(banned)) {
        offenders.push(`${path}:${source.slice(0, m.index).split("\n").length} ${m[0]}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
