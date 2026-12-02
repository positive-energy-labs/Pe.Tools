import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);
export function parseWindowsRoutes(output: string, family: 4 | 6) {
  const lines = output.trim().split(/\r?\n/);
  // Netsh's headings and route labels are localized. The metric, CIDR and interface index are numeric.
  const separator = lines.findIndex((line) => /^\s*-+(?:\s+-+){5}\s*$/.test(line));
  if (separator < 0) throw Error("Unexpected Windows route table layout");
  const rows = lines.slice(separator + 1);
  if (!rows.length) throw Error("Missing Windows routes");
  return rows.map((row) => {
    const columns = row.trim().split(/\t+| {2,}/);
    if (columns.length !== 6) {
      console.warn(
        `Pea browser refused a Windows route row with ${columns.length} columns (expected 6).`,
      );
      throw Error("Invalid Windows route column count");
    }
    const [, , metric, prefix, index] = columns;
    if (
      !/^\d+$/.test(metric) ||
      !/^\d+$/.test(index) ||
      !/^[\da-f:.]+\/\d+$/i.test(prefix) ||
      isIP(prefix.split("/")[0]) !== family
    )
      throw Error("Invalid Windows route row");
    return prefix;
  });
}

async function readWindowsRoutes() {
  return (
    await Promise.all(
      ([4, 6] as const).map(async (family) => {
        const { stdout } = await exec(
          "netsh.exe",
          ["interface", `ipv${family}`, "show", "route", "store=active"],
          { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 },
        );
        return parseWindowsRoutes(stdout, family);
      }),
    )
  ).flat();
}

type Snapshot = { generation: number; routes: BlockList | undefined };
export class BrowserRouteUnavailable extends Error {}
export type BrowserRoutePolicy = {
  <T>(decide: (snapshot: { generation: number; routes: BlockList }) => T): Promise<T>;
  subscribe(listener: (snapshot: Snapshot) => void): () => void;
};

export function specificBrowserRoutes(
  read: () => Promise<readonly string[]>,
  network: () => string,
  now = Date.now,
) {
  let current: Snapshot | undefined;
  let pending: { key: string; generation: number; barrier: boolean; expires: number } | undefined;
  let sequence = 0;
  let publication = Promise.withResolvers<void>();
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const refresh = (key: string, barrier: boolean) => {
    const generation = ++sequence;
    void Promise.resolve()
      .then(read)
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
        return undefined;
      })
      .then((routes) => {
        if (pending?.generation !== generation) return;
        current = { generation, routes };
        pending.expires = now() + 3000;
        publication.resolve();
        publication = Promise.withResolvers<void>();
        for (const listener of listeners) listener(current);
      });
    return { key, generation, barrier, expires: Infinity };
  };
  const schedule = () => {
    const key = network();
    if (pending?.key !== key) pending = refresh(key, true);
    else if (now() >= pending.expires) pending = refresh(key, false);
    return pending;
  };
  const decideLatest: BrowserRoutePolicy = Object.assign(
    async <T>(decide: (snapshot: { generation: number; routes: BlockList }) => T) => {
      while (true) {
        const read = schedule();
        if (!current || (read.barrier && current.generation !== read.generation)) {
          await publication.promise;
          continue;
        }
        if (!current.routes) throw new BrowserRouteUnavailable("Windows routing table unavailable");
        // The callback makes the address decision and dials without yielding to a newer read.
        return decide({ generation: current.generation, routes: current.routes });
      }
    },
    {
      subscribe(listener: (snapshot: Snapshot) => void) {
        listeners.add(listener);
        timer ??= setInterval(schedule, 1000).unref();
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            clearInterval(timer);
            timer = undefined;
          }
        };
      },
    },
  );
  return decideLatest;
}

export const windowsBrowserRoutes = specificBrowserRoutes(readWindowsRoutes, () =>
  JSON.stringify(networkInterfaces()),
);
