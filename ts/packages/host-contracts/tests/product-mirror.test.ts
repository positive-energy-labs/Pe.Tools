// The codegen that produced contracts/product.ts is deleted; the mirror is hand-maintained.
// This test is the sync gate: every `public const string` in the mirrored C# classes must appear
// in the TS object (camelCase) with an identical value. TS-only extras are tolerated (tracked
// separately as dead-constant cleanup), C#-side drift is not. The INSTALLED LAYOUT is not mirrored
// here at all — product.payloads.json is its single authority.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutLayout, checkoutRootFrom } from "../src/service-identity.ts";
import { expect, test } from "vite-plus/test";
import {
  hostProcessIdentity,
  productIdentity,
  productInstallLayout,
  productPathNames,
  scriptingWorkspaceIdentity,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";

const checkoutRoot = checkoutRootFrom(import.meta.dirname)!;
const sourceDir = join(checkoutRoot, checkoutLayout.dotnet);

type ConstMap = Record<string, string>;

/** Parse `public const string Name = <"literal" | Class.Ref | Ref>;` declarations per class. */
function parseCsharpConsts(fileNames: readonly string[]): Record<string, ConstMap> {
  const raw: Record<string, Record<string, { literal?: string; ref?: string }>> = {};
  for (const fileName of fileNames) {
    const source = readFileSync(join(sourceDir, fileName), "utf8");
    for (const classMatch of source.matchAll(/(?:class|record)\s+(\w+)[^{]*\{([\s\S]*?)^\}/gm)) {
      const [, className, body] = classMatch;
      const consts: Record<string, { literal?: string; ref?: string }> = (raw[className] ??= {});
      for (const constMatch of body.matchAll(
        /public const string (\w+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([\w.]+))\s*;/g,
      )) {
        const [, name, literal, ref] = constMatch;
        consts[name] = literal !== undefined ? { literal } : { ref };
      }
    }
  }
  const resolve = (className: string, name: string, depth = 0): string => {
    const entry = raw[className]?.[name];
    if (!entry) throw new Error(`Unresolvable C# const ${className}.${name}`);
    if (entry.literal !== undefined) return entry.literal;
    if (depth > 5) throw new Error(`Const reference cycle at ${className}.${name}`);
    const [refClass, refName] = entry.ref!.includes(".")
      ? (entry.ref!.split(".") as [string, string])
      : [className, entry.ref!];
    return resolve(refClass, refName, depth + 1);
  };
  return Object.fromEntries(
    Object.entries(raw).map(([className, consts]) => [
      className,
      Object.fromEntries(Object.keys(consts).map((name) => [name, resolve(className, name)])),
    ]),
  );
}

const csharp = parseCsharpConsts([
  "Pe.Shared.Product/ProductIdentity.cs",
  "Pe.Shared.Product/ProductPathNames.cs",
  "Pe.Shared.Product/ScriptingWorkspaceLayout.cs",
  "Pe.Shared.HostContracts/Transport/HostEndpoint.cs",
]);

const mirrors: readonly {
  csharpClass: string;
  ts: Record<string, unknown>;
  /** C# const name → TS key, where the mirror deliberately renamed. */
  aliases?: Record<string, string>;
}[] = [
  { csharpClass: "ProductIdentity", ts: productIdentity },
  { csharpClass: "ProductPathNames", ts: productPathNames },
  {
    csharpClass: "HostEndpoint",
    ts: { ...hostProcessIdentity, runtimeServiceHeader: HOST_RUNTIME_SERVICE_HEADER },
  },
  { csharpClass: "ScriptingWorkspaceLayout", ts: scriptingWorkspaceIdentity },
];

test("contracts/product.ts mirrors the C# product and host-endpoint constants", () => {
  for (const { csharpClass, ts, aliases } of mirrors) {
    const consts = csharp[csharpClass];
    expect(consts, `parsed no consts for ${csharpClass}`).toBeTruthy();
    expect(Object.keys(consts).length).toBeGreaterThan(0);
    for (const [name, value] of Object.entries(consts)) {
      const tsKey = aliases?.[name] ?? name.charAt(0).toLowerCase() + name.slice(1);
      expect(ts[tsKey], `${csharpClass}.${name} missing from product.ts as '${tsKey}'`).toBe(value);
    }
  }
});

// Third mirror leg: the product manifest is the deployment authority for the host service, so its
// host payload's name/health/shutdown must equal the same contract constants. After this, every
// host identity string is SDK-owned, mirror-tested, or generated.
const manifestPath = join(checkoutRoot, "product.payloads.json");

test("product.payloads.json host payload mirrors the host service contract", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    payloads: { type: string; name: string; service?: { health?: string; shutdown?: string } }[];
  };
  const host = manifest.payloads.find((p) => p.type === "VersionedApp" && p.name === "host");
  expect(host, "no VersionedApp host payload in product.payloads.json").toBeTruthy();
  expect(host!.name).toBe(hostProcessIdentity.serviceName);
  expect(host!.service?.health).toBe(hostProcessIdentity.healthPath);
  expect(host!.service?.shutdown).toBe(hostProcessIdentity.shutdownPath);
});

// The dev shim is a plain `node` launch (corepack is no exe the shim can start; 0e98869d) of the
// checkout's own jiti on the checkout's Pea source, the entry its package script runs (BUILD.md).
test("pea dev shim runs the checkout's jiti on the checkout's Pea entry", () => {
  const json = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
  const manifest = json<{ payloads: { type: string; name: string; dev?: string }[] }>(manifestPath);
  const workspace = json<{ devDependencies: Record<string, string> }>(
    join(checkoutRoot, "ts", "package.json"),
  );
  const jiti = json<{ bin: { jiti: string } }>(
    join(checkoutRoot, "ts", "node_modules", "jiti", "package.json"),
  );
  const script = json<{ scripts: { pea: string } }>(
    join(checkoutRoot, "ts", "apps", "pea", "package.json"),
  ).scripts.pea;
  expect(script, "the pea package script runs its entry through jiti").toMatch(/\bjiti (\S+)$/);
  const entry = /\bjiti (\S+)$/.exec(script)![1]!;
  const cli = `ts/node_modules/jiti/${jiti.bin.jiti.replace(/^\.\//, "")}`;
  expect(workspace.devDependencies.jiti, "jiti is a pinned workspace dependency").toBeTruthy();
  const pea = manifest.payloads.find((p) => p.type === "PathShim" && p.name === "pea");
  expect(pea?.dev).toBe(`node "{root}/${cli}" "{root}/ts/apps/pea/${entry}"`);
  for (const path of [cli, `ts/apps/pea/${entry}`])
    expect(readFileSync(join(checkoutRoot, path)).length, path).toBeGreaterThan(0);
});

// Native MSI authoring (Pe.Revit.Cli MsiCommand.CollectPayloads) accepts only these payload types;
// LooseFiles and Exe are rejected at pack time. Shared runtime and T3 stay service-less, shortcut-less
// VersionedApp payloads landing directly under bin/runtime and bin/t3.
test("product.payloads.json uses only native-MSI payload types and pins runtime/t3 layout", () => {
  const msiSupported = new Set([
    "VersionedAddin",
    "RevitAddin",
    "VersionedApp",
    "ArchiveApp",
    "PathShim",
    "Cli",
  ]);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    payloads: {
      type: string;
      name: string;
      entry?: string;
      target?: string;
      service?: unknown;
      shortcut?: unknown;
    }[];
  };
  for (const payload of manifest.payloads)
    expect(
      msiSupported.has(payload.type),
      `${payload.name}: unsupported MSI type ${payload.type}`,
    ).toBe(true);

  const runtime = manifest.payloads.find((p) => p.type === "VersionedApp" && p.name === "runtime");
  const t3 = manifest.payloads.find((p) => p.type === "VersionedApp" && p.name === "t3");
  expect(runtime).toMatchObject({ type: "VersionedApp", name: "runtime", entry: "node.exe" });
  expect(runtime?.service).toBeUndefined();
  expect(runtime?.shortcut).toBeUndefined();
  expect(runtime?.target).toBeUndefined();
  expect(t3).toMatchObject({ type: "VersionedApp", name: "t3", entry: "dist/bin.mjs" });
  expect(t3?.service).toBeUndefined();
  expect(t3?.shortcut).toBeUndefined();
  expect(t3?.target).toBeUndefined();
  expect(productInstallLayout["VersionedApp:runtime"]).toBe("bin/runtime/node.exe");
  expect(productInstallLayout["VersionedApp:t3"]).toBe("bin/t3/dist/bin.mjs");
});
