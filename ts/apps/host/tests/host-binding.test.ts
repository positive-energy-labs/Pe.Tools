import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeShutdownFor,
  claimServiceHost,
} from "@pe/host-contracts/node/service-credentials";
import { currentDiagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { discoverService, readServiceFile } from "@pe/host-contracts/node/service-credentials";
import { writeServiceFile } from "@pe/revit-client/pe-service";
import { afterEach, expect, test } from "vite-plus/test";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("SDK verified discovery finds a live claimed incumbent via its owner lock without spawning PowerShell", async () => {
  const root = temp();
  const emptyPathDir = temp();
  const claimed = await claimServiceHost(root, {
    name: "host",
    lane: "installed",
    version: "0.7.31",
    port: 5180,
    executablePath: process.execPath,
    shutdown: "/admin/shutdown",
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw Error(claimed.reason);
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  try {
    expect(claimed.handle.serviceFile.lockIdentity).toBeTruthy();
    expect(await discoverService(root, "host")).toEqual(claimed.handle.serviceFile);
    // SDK beta.242 probes the kernel-released SQLite owner lock rather than spawning PowerShell,
    // so discovery succeeds even when PATH holds no executables.
    process.env.PATH = emptyPathDir;
    if (prevPathWin !== undefined) process.env.Path = emptyPathDir;
    expect(await discoverService(root, "host", { verifyOwner: true })).toEqual(
      claimed.handle.serviceFile,
    );
    expect(await readServiceFile(root, "host")).toEqual(claimed.handle.serviceFile);
    expect(await discoverService(root, "host")).toEqual(claimed.handle.serviceFile);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathWin === undefined) delete process.env.Path;
    else process.env.Path = prevPathWin;
    await claimed.handle.release();
  }
});

test("claim denial and release revoke only their own shutdown credentials", async () => {
  const root = temp();
  const descriptor = {
    name: "host",
    lane: "installed",
    version: "test",
    port: 53123,
    executablePath: process.execPath,
    shutdown: "/admin/shutdown",
    policy: { evicts: [] },
  };
  const result = await claimServiceHost(root, descriptor);
  if (!result.claimed) throw Error(result.reason);
  const { handle } = result;
  const token = reveal(handle.serviceFile.token);
  try {
    expect(currentDiagnosticSecrets().has(token)).toBe(true);
    const record = await readServiceFile(root, descriptor.name);
    if (!record) throw Error("Missing service receipt");
    const before = currentDiagnosticSecrets();
    expect(before.has(token)).toBe(true);
    const denied = await claimServiceHost(root, descriptor);
    expect(denied.claimed).toBe(false);
    expect(currentDiagnosticSecrets()).toEqual(before);
    expect(authorizeShutdownFor(handle)({ "x-pe-service-token": token }, null)).toBe(true);
    expect(JSON.stringify(handle)).not.toContain(token);

    const successorToken = "fixture-successor-credential";
    await writeServiceFile(root, descriptor.name, {
      ...record,
      instanceId: "successor",
      token: () => successorToken,
    });
    await handle.release();
    expect(() => reveal(handle.serviceFile.token)).toThrow(TypeError);
    expect(() => reveal(record.token)).toThrow(TypeError);
    const successor = await readServiceFile(root, descriptor.name);
    expect(successor?.instanceId).toBe("successor");
    expect(reveal(successor!.token)).toBe(successorToken);
    expect(currentDiagnosticSecrets().has(successorToken)).toBe(true);
  } finally {
    await handle.release();
  }
}, 15_000);

const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "pe-binding-"));
  roots.push(root);
  return root;
};
