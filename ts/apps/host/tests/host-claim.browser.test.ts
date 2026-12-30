import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { discoverService, serviceFilePath } from "@positive-energy/revit-client/pe-service";
import { expect, test, vi } from "vite-plus/test";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import registerPePlugin from "../src/plugin.ts";
import { createMockPluginServer } from "./plugin-harness.ts";

const { rootPath, serviceName } = resolveDesktopHostConfig();
const portFile = serviceFilePath(rootPath, serviceName).replace(/\.json$/, ".port");

async function startHost() {
  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  await registerPePlugin(harness.host);
  const { port, base } = await harness.listen();
  harness.fireListening(port);
  const relayStatus = async (headers?: Record<string, string>) =>
    (await fetch(`${base}/pe/browser/sessions`, { headers })).status;
  return { harness, port, relayStatus };
}

test.skipIf(process.platform === "win32")(
  "the relay accepts the published token while the Host is still starting, and answers 503 once it stops",
  async () => {
    rmSync(portFile, { force: true });
    mkdirSync(dirname(portFile), { recursive: true });
    execFileSync("mkfifo", [portFile]);
    const { harness, port, relayStatus } = await startHost();
    try {
      const { token } = await vi.waitFor(async () => {
        const receipt = await discoverService(rootPath, serviceName);
        if (receipt?.port !== port) throw Error("The Host has not published its receipt");
        return receipt;
      }, 10_000);
      const headers = { "x-pe-service-token": token() };
      await new Promise((done) => setTimeout(done, 300));
      const whileStarting = await relayStatus(headers);
      expect(await readFile(portFile, "utf8")).toBe(String(port));
      expect(whileStarting).toBe(200);
      for (const stop of harness.shutdownCbs) await stop();
      expect(await relayStatus()).toBe(503);
    } finally {
      rmSync(portFile, { force: true });
      await harness.closeAll();
    }
  },
  60_000,
);

test("a startup step that fails after the claim leaves the relay answering 503", async () => {
  const blocked = hostContextTokenPath(rootPath, serviceName);
  rmSync(blocked, { force: true });
  mkdirSync(blocked, { recursive: true });
  const { harness, relayStatus } = await startHost();
  try {
    await vi.waitFor(() => expect(harness.shutdownRequested).toBe(1), 10_000);
    expect(await relayStatus()).toBe(503);
  } finally {
    await harness.closeAll();
    rmSync(blocked, { recursive: true, force: true });
  }
}, 60_000);
