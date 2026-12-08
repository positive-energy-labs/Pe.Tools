import { afterEach, vi } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimServiceHost,
  type ServiceHostDescriptor,
  type ServiceHostHandle,
} from "@pe/host-contracts/pe-service-host";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";

const roots: string[] = [];
const claims: ServiceHostHandle[] = [];
afterEach(async () => {
  try {
    await Promise.all(claims.splice(0).map((claim) => claim.release()));
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});

export async function claimFixtureHost(
  root: string,
  descriptor: Pick<ServiceHostDescriptor, "name" | "port" | "lane" | "sourceRoot">,
) {
  const claim = await claimServiceHost(root, {
    ...descriptor,
    version: "test",
    executablePath: process.execPath,
    shutdown: "/admin/shutdown",
    policy: { evicts: [] },
  });
  if (!claim.claimed) throw Error(claim.reason);
  return claim.handle;
}

/** A verified service claim for the controlled HTTP transport each test substitutes. */
export async function fakeRuntimeHost(base: string): Promise<string> {
  const url = new URL(base);
  if (url.hostname !== "127.0.0.1" || !url.port)
    throw Error("The fake host needs an exact loopback port.");
  const local = mkdtempSync(join(tmpdir(), "pe-fake-runtime-host-"));
  roots.push(local);
  vi.stubEnv("LOCALAPPDATA", local);
  const productHome = process.env.PE_TOOLS_PRODUCT_HOME?.trim() || local;
  mkdirSync(productHome, { recursive: true });
  const isolatedHome = mkdtempSync(join(productHome, "runtime-host-"));
  roots.push(isolatedHome);
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", isolatedHome);
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", base);
  const owner = resolveRuntimeOwner();
  claims.push(
    await claimFixtureHost(owner.rootPath, {
      name: owner.serviceName,
      port: Number(url.port),
      lane: owner.lane,
      sourceRoot: owner.sourceRoot ?? undefined,
    }),
  );
  return base;
}
