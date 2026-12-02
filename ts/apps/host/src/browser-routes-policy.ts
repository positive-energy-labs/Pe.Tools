import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const prefixes = z.array(z.string());
async function readWindowsRoutes() {
  const { stdout } = await exec(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; ConvertTo-Json -InputObject @((Get-NetRoute -PolicyStore ActiveStore).DestinationPrefix) -Compress",
    ],
    { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return prefixes.parse(JSON.parse(stdout));
}

export function specificBrowserRoutes(
  read: () => Promise<readonly string[]>,
  network: () => string,
  now = Date.now,
) {
  let snapshot: { key: string; expires: number; routes: Promise<BlockList> } | undefined;
  return async () => {
    const key = network();
    if (snapshot?.key === key && now() < snapshot.expires) return snapshot.routes;
    const routes = read()
      .then((rows) => {
        if (!rows.length) throw Error("Missing Windows routes");
        const result = new BlockList();
        for (const row of rows) {
          const [address, bits, extra] = row.split("/");
          const family = isIP(address);
          if (extra !== undefined || !family || !/^\d+$/.test(bits ?? ""))
            throw Error("Invalid Windows route");
          if (Number(bits) === 0) continue;
          result.addSubnet(address, Number(bits), family === 6 ? "ipv6" : "ipv4");
        }
        return result;
      })
      .catch(() => {
        console.warn(
          "Pea browser refused network access because the Windows routing table could not be read.",
        );
        throw Error("Windows routing table unavailable");
      });
    snapshot = { key, expires: now() + 3000, routes };
    return routes;
  };
}

export const windowsBrowserRoutes = specificBrowserRoutes(readWindowsRoutes, () =>
  JSON.stringify(networkInterfaces()),
);
