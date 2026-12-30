import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const tsRoot = resolve(import.meta.dirname, "../../..");
const oxlint = createRequire(createRequire(import.meta.url).resolve("vite-plus/package.json"))
  .resolve("oxlint/package.json")
  .replace(/package\.json$/, "bin/oxlint");
const plugin = resolve(tsRoot, "scripts/oxlint-boundaries.js").replaceAll("\\", "/");

const flagged: Record<string, [relPath: string, source: string, rule: string]> = {
  "react-query-import": [
    "apps/web/src/shell/bad-rq.ts",
    `import { useQuery } from "@tanstack/react-query";\nexport { useQuery };\n`,
    "import-boundaries",
  ],
  "pe-kit-import": [
    "apps/web/src/shell/bad-kit.ts",
    `import { x } from "@pe/kit";\nexport { x };\n`,
    "import-boundaries",
  ],
  "base-ui-import": [
    "apps/web/src/shell/bad-base-ui.ts",
    `import { Dialog } from "@base-ui/react/dialog";\nexport { Dialog };\n`,
    "import-boundaries",
  ],
  "radix-ui-import": [
    "apps/web/src/shell/bad-radix-ui.ts",
    `import * as Dialog from "@radix-ui/react-dialog";\nexport { Dialog };\n`,
    "import-boundaries",
  ],
  "ui-sdk-outside-ui": [
    "apps/web/src/shell/bad-ui-sdk.ts",
    `import { Popover } from "@ui-sdk/react";\nexport { Popover };\n`,
    "import-boundaries",
  ],
  "ui-sdk-create-history-inside-ui": [
    "packages/ui/src/tactile/bad-history.ts",
    `import { createHistory } from "@ui-sdk/core";\nexport { createHistory };\n`,
    "import-boundaries",
  ],
  "ui-sdk-namespace-create-history-inside-ui": [
    "packages/ui/src/tactile/bad-history-ns.ts",
    `import * as core from "@ui-sdk/core";\nexport const h = core.createHistory;\n`,
    "import-boundaries",
  ],
  "ui-sdk-default-core-inside-ui": [
    "packages/ui/src/tactile/bad-core-default.ts",
    `import core from "@ui-sdk/core";\nexport { core };\n`,
    "import-boundaries",
  ],
  "ui-sdk-dynamic-import-inside-ui": [
    "packages/ui/src/tactile/bad-core-dynamic.ts",
    `export const load = () => import("@ui-sdk/core");\n`,
    "import-boundaries",
  ],
  "ui-imports-web": [
    "packages/ui/src/bad-web.ts",
    `import { x } from "@pe/web/route";\nexport { x };\n`,
    "import-boundaries",
  ],
  "hotkeys-outside-keys": [
    "apps/web/src/shell/bad-keys.ts",
    `import { useHotkey } from "@tanstack/react-hotkeys";\nexport { useHotkey };\n`,
    "import-boundaries",
  ],
  "prod-imports-test": [
    "apps/host/src/bad-test-ref.ts",
    `import { helper } from "./foo.test.ts";\nexport { helper };\n`,
    "import-boundaries",
  ],
  "product-path-ambient-node-path": [
    "apps/host/src/product-paths.ts",
    `import { join } from "node:path";\nexport { join };\n`,
    "import-boundaries",
  ],
  "shared-pkg-imports-product": [
    "packages/runtime/src/bad-prod.ts",
    `import { x } from "@pe/ducts/product";\nexport { x };\n`,
    "import-boundaries",
  ],
  "shared-pkg-imports-mcps": [
    "packages/runtime/src/bad-mcps.ts",
    `import { x } from "@pe/mcps/server";\nexport { x };\n`,
    "import-boundaries",
  ],
  "lower-pkg-imports-product-catalog": [
    "packages/runtime/src/bad-catalog.ts",
    `import { x } from "@pe/product-catalog/actions";\nexport { x };\n`,
    "import-boundaries",
  ],
  "portable-contracts-import-node-builtin": [
    "packages/host-contracts/src/bad-fs.ts",
    `export { readFileSync } from "node:fs";\n`,
    "import-boundaries",
  ],
  "portable-contracts-import-node-relative": [
    "packages/host-contracts/src/bad-relative.ts",
    `export { appendLine } from "./node/kinds.ts";\n`,
    "import-boundaries",
  ],
  "portable-registry-imports-node-relative": [
    "packages/product-catalog/src/bad-relative.ts",
    `export { routes } from "./node/routes.ts";\n`,
    "import-boundaries",
  ],
  "portable-registry-imports-node-adapter": [
    "packages/product-catalog/src/bad-store.ts",
    `export { read } from "@pe/host-contracts/node/kinds";\n`,
    "import-boundaries",
  ],
  "product-imports-app": [
    "products/ducts/web/src/fans/bad-app.ts",
    `import { x } from "@pe/web/route";\nexport { x };\n`,
    "import-boundaries",
  ],
  "lower-pkg-imports-runtime": [
    "packages/host-contracts/src/agent/bad-rt.ts",
    `import { x } from "@pe/runtime/basis";\nexport { x };\n`,
    "import-boundaries",
  ],
  "host-contracts-root-imports-agent-relative": [
    "packages/host-contracts/src/bad-agent-ref.ts",
    `import { x } from "./agent/pe-api";\nexport { x };\n`,
    "import-boundaries",
  ],
  "host-contracts-root-imports-agent-package": [
    "packages/host-contracts/src/bad-agent-import.ts",
    `import { x } from "@pe/host-contracts/agent";\nexport { x };\n`,
    "import-boundaries",
  ],
  "host-contracts-root-imports-agent-subpath": [
    "packages/host-contracts/src/bad-agent-subpath.ts",
    `import { x } from "@pe/host-contracts/agent/pe-api";\nexport { x };\n`,
    "import-boundaries",
  ],
  "host-imports-mcp-invocation-context": [
    "apps/host/src/bad-ctx.ts",
    `import { InvocationContext } from "@pe/mcps/shared";\nexport { InvocationContext };\n`,
    "import-boundaries",
  ],
  "route-eager-fixture": [
    "apps/web/src/families/route.ts",
    `import data from "./seeds.fixture.ts";\nexport { data };\n`,
    "import-boundaries",
  ],
  "neutral-extensionless-import": [
    "products/ducts/contract/src/bad.neutral.ts",
    `import { x } from "./value";\nexport { x };\n`,
    "import-boundaries",
  ],
  "neutral-react-runtime": [
    "products/ducts/contract/src/bad-react.neutral.ts",
    `import React from "react";\nexport { React };\n`,
    "import-boundaries",
  ],
  "product-layer-upward": [
    "products/ducts/contract/src/fans/bad-layer.ts",
    `import { x } from "@pe/ducts/web/fans/mount";\nexport { x };\n`,
    "product-layers",
  ],
  "contract-imports-domain-root": [
    "products/ducts/contract/src/bad-root.ts",
    `import type { DuctNode } from "@pe/ducts";`,
    "product-layers",
  ],
  "contract-inline-type-imports-host": [
    "products/ducts/contract/src/bad-type.ts",
    `export type Host = typeof import("@pe/ducts/host");`,
    "product-layers",
  ],
  "contract-imports-host": [
    "products/ducts/contract/src/bad-host.ts",
    `export * from "../../host/src/index.ts";`,
    "product-layers",
  ],
  "domain-imports-host": [
    "products/ducts/domain/src/bad-host.ts",
    `export * from "@pe/ducts/host/product/fans";`,
    "product-layers",
  ],
  "domain-imports-web": [
    "products/ducts/domain/src/bad-web.ts",
    `import "../../web/src/fans/mount.tsx";`,
    "product-layers",
  ],
  "no-host-imports-web": [
    "products/ducts/host/src/bad-web.ts",
    `export const mount = () => import("@pe/ducts/web/fans/mount");`,
    "product-layers",
  ],
  "no-web-imports-host": [
    "products/ducts/web/src/bad-host.ts",
    `import "../../host/src/index.ts";`,
    "product-layers",
  ],
  "product-layer-private-export": [
    "products/ducts/web/src/bad-private.ts",
    `import "@pe/ducts/contract/private";`,
    "product-layers",
  ],
  "product-layer-cross-product-relative-contract": [
    "products/rooms/web/src/bad-relative.ts",
    `import "../../../ducts/contract/src/product.ts";`,
    "product-layers",
  ],
  "product-layer-cross-product-domain": [
    "products/rooms/web/src/bad-layer.ts",
    `import { x } from "@pe/ducts/domain/airflow";\nexport { x };\n`,
    "product-layers",
  ],
  "route-chrome-pane-import": [
    "apps/web/src/families/bad-pane.tsx",
    `import { Pane } from "@pe/ui/pane";\nexport const C = () => <Pane />;\n`,
    "route-boundaries",
  ],
  "route-closure-cross-route": [
    "apps/web/src/families/bad-cross.ts",
    `import { x } from "#/pods/route";\nexport { x };\n`,
    "route-boundaries",
  ],
  "route-closure-fetch": [
    "apps/web/src/families/bad-fetch.ts",
    `export const go = () => fetch("/pe/status");\n`,
    "route-boundaries",
  ],
  "host-door-bypass": [
    "apps/web/src/shell/bad-door.ts",
    `import { hostFetch } from "@pe/web-kernel/host/runtime";\nexport { hostFetch };\n`,
    "route-boundaries",
  ],
  "raw-json-transport": [
    "apps/web/src/open/bad-json.ts",
    `declare function requestJson(u: string): void;\nrequestJson("/x");\n`,
    "route-boundaries",
  ],
  "second-event-source": [
    "apps/web/src/open/bad-sse.ts",
    `export const open = (u: string) => new EventSource(u);\n`,
    "route-boundaries",
  ],
  "second-atom-registry": [
    "apps/web/src/open/bad-reg.ts",
    `declare const AtomRegistry: { make(): unknown };\nexport const r = AtomRegistry.make();\n`,
    "route-boundaries",
  ],
  "ducts-composition-pane": [
    "products/ducts/web/src/fans/picture.tsx",
    `export const P = () => <Pane />;\n`,
    "route-boundaries",
  ],
  "react-selection-state": [
    "apps/web/src/routes/bad-sel.tsx",
    `declare function useState<T>(x: T): [T, (v: T) => void];\nexport function C() { const [selectedIds, setSelectedIds] = useState<string[]>([]); return [selectedIds, setSelectedIds]; }\n`,
    "route-boundaries",
  ],
  "snapshot-slots-bypass": [
    "products/ducts/web/src/fans/bad-slot.ts",
    `declare const ductParameterSlots: unknown;\nexport const x = ductParameterSlots;\n`,
    "domain-invariants",
  ],
  "k1-call-entry-branch": [
    "apps/host/src/call-route.ts",
    `export function go(key: string) { return key === "ducts.snapshot.walk"; }\n`,
    "domain-invariants",
  ],
  "fixture-lane-branch": [
    "apps/host/src/demo-owner.ts",
    `export function run(opKey: string) { return opKey === "revit.view.open"; }\n`,
    "domain-invariants",
  ],
  "action-receipt-key": [
    "packages/host-contracts/src/agent/action-receipts.ts",
    `export const k = "ducts.snapshot.walk";\n`,
    "domain-invariants",
  ],
  "host-core-node-builtin": [
    "packages/host-core/src/bad-fs.ts",
    `import { readFileSync } from "node:fs";\nexport { readFileSync };\n`,
    "host-core",
  ],
  "host-core-bare-builtin": [
    "packages/host-core/src/bad-path.ts",
    `import { join } from "path";\nexport { join };\n`,
    "host-core",
  ],
  "host-core-platform-node": [
    "packages/host-core/src/bad-platform.ts",
    `import { NodeRuntime } from "@effect/platform-node";\nexport { NodeRuntime };\n`,
    "host-core",
  ],
  "host-core-node-contract": [
    "packages/host-core/src/bad-contract.ts",
    `import { x } from "@pe/host-contracts/node/service-identity";\nexport { x };\n`,
    "host-core",
  ],
  "host-core-browser": [
    "packages/host-core/src/bad-browser.ts",
    `import { openBrowser } from "@pe/browser";\nexport { openBrowser };\n`,
    "host-core",
  ],
  "host-core-apps-relative": [
    "packages/host-core/src/bad-apps.ts",
    `import { x } from "../../../apps/host/src/x.ts";\nexport { x };\n`,
    "host-core",
  ],
  "host-core-prepare": [
    "packages/host-core/src/bad-prepare.ts",
    `declare const db: { prepare(sql: string): unknown };\nexport const s = db.prepare("SELECT 1");\n`,
    "host-core",
  ],
  "host-core-raw-run": [
    "packages/host-core/src/bad-run.ts",
    `declare const q: { run(): unknown };\nexport const r = q.run();\n`,
    "host-core",
  ],
  "host-core-process-global": [
    "packages/host-core/src/bad-global.ts",
    `declare function hostPeDb(): unknown;\nexport const d = hostPeDb();\n`,
    "host-core",
  ],
};

const allowed: Record<string, [relPath: string, source: string]> = {
  "hotkeys-inside-keys": [
    "packages/ui/src/write/keys.ts",
    `import { useHotkey } from "@tanstack/react-hotkeys";\nexport { useHotkey };\n`,
  ],
  "ui-sdk-inside-ui": [
    "packages/ui/src/tactile/ok-ui-sdk.ts",
    `import { Popover } from "@ui-sdk/react";\nexport { Popover };\n`,
  ],
  "neutral-type-only-react": [
    "products/ducts/contract/src/ok.neutral.ts",
    `import type { ReactNode } from "react";\nimport { v } from "./value.ts";\nexport type N = ReactNode;\nexport { v };\n`,
  ],
  "design-system-pane-exempt": [
    "apps/web/src/design-system/ok-pane.tsx",
    `import { Pane } from "@pe/ui/pane";\nexport const C = () => <Pane />;\n`,
  ],
  "host-door-inert-action-client": [
    "apps/web/src/open/ok-action.ts",
    `import { actionResult, type DetachedAction } from "../../../../packages/product-catalog/src/client/action-client";\nexport { actionResult, type DetachedAction };\n`,
  ],
  "selection-boolean-and-dom-ref": [
    "apps/web/src/families/ok-sel.tsx",
    `declare function useState<T>(x: T): [T, (v: T) => void];\ndeclare function useRef<T>(x: T): { current: T };\nexport function C() { const [selection] = useState<boolean>(false); const activeId = useRef<HTMLInputElement | null>(null); return [selection, activeId]; }\n`,
  ],
  "product-layer-downward-domain": [
    "products/ducts/host/src/ok-layer.ts",
    `import "@pe/ducts"; import "../../domain/src/airflow.ts";`,
  ],
  "product-layer-cross-product-contract": [
    "products/rooms/contract/src/ok-layer.ts",
    `import "@pe/loads/contract/house";`,
  ],
  "product-layer-downward-contract": [
    "products/ducts/web/src/fans/ok-layer.ts",
    `import { x } from "@pe/ducts/product/fans";\nexport { x };\n`,
  ],
  "host-core-effect-stream-run": [
    "packages/host-core/src/ok-stream.ts",
    `import { Sink, Stream } from "effect";\nexport const n = Stream.run(Stream.make(1), Sink.count);\n`,
  ],
  "host-core-portable-contract": [
    "packages/host-core/src/ok-contract.ts",
    `import { x } from "@pe/host-contracts/homes";\nexport { x };\n`,
  ],
  "host-core-tests-may-use-node": [
    "packages/host-core/tests/ok-node.ts",
    `import { readFileSync } from "node:fs";\nexport { readFileSync };\n`,
  ],
};

let dir: string;
let diagnosticsByFile: Map<string, string[]>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "oxlint-boundaries-probe-"));
  const root = dir.replaceAll("\\", "/");
  for (const [, [relPath, source]] of Object.entries(flagged)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, source);
  }
  for (const [, [relPath, source]] of Object.entries(allowed)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, source);
  }
  const rules = [
    "pe-boundaries/import-boundaries",
    "pe-boundaries/product-layers",
    "pe-boundaries/route-boundaries",
    "pe-boundaries/domain-invariants",
    "pe-boundaries/host-core",
  ];
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      jsPlugins: [plugin],
      rules: Object.fromEntries(rules.map((r) => [r, ["error", { root }]])),
    }),
  );
  let out = "";
  try {
    out = execFileSync(
      process.execPath,
      [
        oxlint,
        "-c",
        "config.json",
        "-A",
        "all",
        ...rules.flatMap((r) => ["-D", r]),
        "-f",
        "json",
        "apps",
        "packages",
        "products",
      ],
      { cwd: dir, encoding: "utf8" },
    );
  } catch (error) {
    out = (error as { stdout: string }).stdout;
  }
  if (!out.startsWith("{")) throw new Error(out);
  diagnosticsByFile = new Map();
  for (const d of JSON.parse(out).diagnostics as { code: string; filename: string }[]) {
    const rel = d.filename.replaceAll("\\", "/");
    diagnosticsByFile.set(rel, [...(diagnosticsByFile.get(rel) ?? []), d.code]);
  }
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("pe-boundaries oxlint rules actively enforce every moved guard", () => {
  for (const [name, [relPath, , rule]] of Object.entries(flagged)) {
    it(`flags ${name}`, () => {
      expect(diagnosticsByFile.get(relPath) ?? []).toContain(`pe-boundaries(${rule})`);
    });
  }
  for (const [name, [relPath]] of Object.entries(allowed)) {
    it(`passes ${name}`, () => {
      expect(diagnosticsByFile.get(relPath) ?? []).toEqual([]);
    });
  }
});
