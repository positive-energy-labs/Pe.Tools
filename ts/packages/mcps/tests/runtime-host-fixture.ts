import { afterEach, vi } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serviceFilePath } from "@pe/host-contracts/pe-service";
import { resolveLaneAndRoot } from "../src/shared/host-config.ts";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import type { CaptureReceipt } from "@pe/agent-contracts";
import type { NativeReadOutput } from "@pe/agent-contracts/native-output-read";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A same-owner discovery receipt for the controlled HTTP transport each test substitutes. */
export function fakeRuntimeHost(base = "http://127.0.0.1:19999"): string {
  const url = new URL(base);
  if (url.hostname !== "127.0.0.1" || !url.port)
    throw Error("The fake host needs an exact loopback port.");
  const owner = resolveLaneAndRoot();
  const local = mkdtempSync(join(tmpdir(), "pe-fake-runtime-host-"));
  roots.push(local);
  vi.stubEnv("LOCALAPPDATA", local);
  const productHome = process.env.PE_TOOLS_PRODUCT_HOME?.trim();
  if (productHome) {
    mkdirSync(productHome, { recursive: true });
    const isolatedHome = mkdtempSync(join(productHome, "runtime-host-"));
    roots.push(isolatedHome);
    vi.stubEnv("PE_TOOLS_PRODUCT_HOME", isolatedHome);
  }
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", base);
  const path = serviceFilePath(runtimeRoot(), owner.serviceName);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 3,
      instanceId: "controlled-test-transport",
      processStartUtc: new Date().toISOString(),
      pid: process.pid,
      port: Number(url.port),
      lane: owner.lane,
      sourceRoot: owner.sourceRoot,
      version: "test",
      token: "test",
    }),
  );
  return base;
}

/** The projected model capture returned by the Host's native read door. */
export function fixtureViewImage(
  documentKey: string,
  label: string,
  asset: Pick<CaptureReceipt, "id" | "sha" | "byteSize" | "url"> | null,
): NativeReadOutput<"revit.context.view-image"> {
  const capture = asset && {
    ...asset,
    at: "2026-12-04T00:00:00Z",
    origin: "agent",
    document: {},
    view: {},
    focus: null,
    registration: null,
    marks: [],
  };
  return {
    view: { kind: "View", documentKey, elementId: 1, uniqueId: "fixture-view", label },
    lens: { basis: "UserView", viewId: 1 },
    hidden: [],
    marks: [],
    notDrawn: [],
    refused: capture === null,
    byteSize: capture?.byteSize ?? 0,
    width: capture ? 1500 : 0,
    height: capture ? 1500 : 0,
    capture,
    imageUrl: capture?.url ?? null,
  };
}
