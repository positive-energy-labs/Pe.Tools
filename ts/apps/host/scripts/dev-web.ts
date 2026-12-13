import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "vite-plus";
import {
  checkoutRootFrom,
  productRoot,
  productScratchPath,
} from "@pe/host-contracts/node/service-identity";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { publishDevTraySession } from "./dev-tray-session.ts";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";

if (!process.send) throw new Error("Run vp run dev from the host or workspace package.");
const disconnected = once(process, "disconnect");
const [file] = await Promise.race([
  once(process, "message") as Promise<
    [
      {
        port: number;
        sourceRoot: string;
        name: string;
        hostPid: number;
        publish: boolean;
        instanceId: string;
      },
    ]
  >,
  disconnected.then(() => {
    throw new Error("Host exited before frontend startup");
  }),
]);
const webRoot = resolve(import.meta.dirname, "../../web");
const sourceRoot = checkoutRootFrom(webRoot);
if (!sourceRoot || resolve(file.sourceRoot).toLowerCase() !== sourceRoot.toLowerCase())
  throw new Error("Dev frontend and host must belong to the same checkout.");
const baseUrl = `http://127.0.0.1:${file.port}`;
process.env.PE_TOOLS_HOST_BASE_URL = baseUrl;
process.env[hostProcessIdentity.serviceNameVariable] = file.name;
// Each launch owns its optimizer files, including after an abrupt backend/watch exit.
// The host told this child its checkout (checked above); scratch follows that dev owner.
const scratch = productScratchPath(productRoot({ lane: "dev", sourceRoot, installedRoot: null }));
await mkdir(scratch, { recursive: true });
const cacheDir = await mkdtemp(join(scratch, "pe-vite-"));
let vite: Awaited<ReturnType<typeof createServer>> | undefined;
try {
  vite = await createServer({
    root: webRoot,
    configFile: join(webRoot, "vite.config.ts"),
    cacheDir,
    clearScreen: false,
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("Vite did not bind TCP");
  const url = `http://127.0.0.1:${address.port}`;
  if (file.publish)
    await publishDevTraySession({
      schemaVersion: 1,
      sourceRoot,
      serviceFile: serviceFilePath(
        productRoot({ lane: "dev", sourceRoot, installedRoot: null }),
        file.name,
      ),
      hostInstanceId: file.instanceId,
      frontendOrigin: url,
      frontendPid: process.pid,
      frontendStartUtc: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    });
  console.log(
    `Dev checkout: ${sourceRoot}\nBrowser: ${url}\nBackend: ${baseUrl} (pid ${file.hostPid})`,
  );
  if (process.connected)
    await new Promise<void>((resolve, reject) =>
      process.send!(url, (error) => (error ? reject(error) : resolve())),
    );
  await disconnected;
} finally {
  await vite?.close();
  await rm(cacheDir, { recursive: true, force: true });
}
