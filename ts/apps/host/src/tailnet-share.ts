import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { connect, isIP } from "node:net";
import { join } from "node:path";
import type { Verified } from "@pe/host-core";
import { execHostFile } from "@pe/host-internal/host-child";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { z } from "zod";
import { isLoopbackPeer } from "./local/plugin-types.ts";

export type Tailscale = (args: readonly string[]) => Promise<string>;
type Owner = { readonly id: string; readonly login: string };
type Owned = Extract<Verified, { kind: "mcp-client" }>;
type Device = { id: string; name: string; lastConnectedAt: string };
type Mounted = { readonly port: number; readonly secret: string; readonly dnsName: string };
type Published = Mounted & { readonly owner: Owner | undefined };
type Known = { readonly until: number; readonly device: Promise<Owned | null>; stranger: boolean };

const DOOR =
  /^\/pe\/tailnet\/([A-Za-z0-9_-]{43})(\/pe\/mcp|\/\.well-known)((?:\/[^?]*)?(?:\?.*)?)$/;
export const TAILNET_DOOR_PREFIX = "/pe/tailnet/";
const OAUTH_DISCOVERY = /^\/oauth-(?:protected-resource|authorization-server)(?:[/?]|$)/;
const markerName = "tailscale-serve.enabled";
const devicesName = "tailnet-devices.json";
const mountedName = "tailnet-serve.json";

// FOOTGUN: older Tailscale accounts have 64-bit user IDs that a JavaScript number rounds.
const parseExact = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" ? (context?.source ?? String(value)) : value,
  );

const statusSchema = z.object({
  BackendState: z.string(),
  Self: z
    .object({
      DNSName: z.string().default(""),
      UserID: z.string(),
      Tags: z.array(z.string()).nullish(),
      CapMap: z.record(z.string(), z.unknown()).nullish(),
    })
    .nullish(),
  User: z.record(z.string(), z.object({ LoginName: z.string() })).nullish(),
});
const serveSchema = z
  .object({
    TCP: z.record(z.string(), z.object({ TCPForward: z.string().optional() })).nullish(),
    Web: z
      .record(
        z.string(),
        z.object({
          Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).nullish(),
        }),
      )
      .nullish(),
    AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
  })
  .nullable();
const whoisSchema = z.object({
  Node: z.object({
    StableID: z.string().min(1),
    Name: z.string().default(""),
    Tags: z.array(z.string()).nullish(),
  }),
  UserProfile: z.object({ ID: z.string() }),
});
const devicesSchema = z.array(
  z.object({ id: z.string(), name: z.string(), lastConnectedAt: z.string() }),
);

const mountedSchema = z.object({ port: z.number(), secret: z.string(), dnsName: z.string() });

class ShareProblem extends Error {}

const tailscaleCli: Tailscale = async (args) => {
  const candidates =
    process.platform === "win32"
      ? [
          "tailscale.exe",
          join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"),
        ]
      : ["tailscale"];
  for (const file of candidates) {
    try {
      return (await execHostFile(file, args, { windowsHide: true, timeout: 15_000 })).stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new ShareProblem("Install Tailscale on this computer and sign in, then try again.");
};

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1_000 });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(true));
    socket.once("error", () => done(false));
  });

const mountsOf = ({ port, secret }: Mounted) => ({
  "/": `http://127.0.0.1:${port}`,
  [PE_MCP_PATH]: `http://127.0.0.1:${port}${TAILNET_DOOR_PREFIX}${secret}${PE_MCP_PATH}`,
  "/.well-known": `http://127.0.0.1:${port}${TAILNET_DOOR_PREFIX}${secret}/.well-known`,
});

const portOf = (target: string | undefined) =>
  Number(/^http:\/\/127\.0\.0\.1:(\d+)/.exec(target ?? "")?.[1]) || undefined;

const single = (value: string | string[] | undefined) =>
  typeof value === "string" ? value : undefined;

const owned = new WeakMap<IncomingMessage, Owned>();
export const tailnetOwnerOf = (raw: IncomingMessage | undefined) => raw && owned.get(raw);

export type TailnetShare = ReturnType<typeof createTailnetShare>;

export function createTailnetShare(stateDir: string, tailscale: Tailscale = tailscaleCli) {
  const marker = join(stateDir, markerName);
  const devicesFile = join(stateDir, devicesName);
  const mountedFile = join(stateDir, mountedName);
  let port = 0;
  let published: Published | undefined;
  let mounted: Mounted | undefined;
  let problem: string | null = null;
  let signIn = true;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const known = new Map<string, Known>();
  let devices: Device[] = [];
  try {
    devices = devicesSchema.parse(JSON.parse(readFileSync(devicesFile, "utf8")));
  } catch {}
  try {
    mounted = mountedSchema.parse(JSON.parse(readFileSync(mountedFile, "utf8")));
  } catch {}

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  const enabled = () => existsSync(marker);
  const readServe = async () =>
    serveSchema.parse(JSON.parse((await tailscale(["serve", "status", "--json"])) || "null"));

  const readSelf = async () => {
    const status = statusSchema.parse(parseExact(await tailscale(["status", "--json"])));
    const dnsName = status.Self?.DNSName.replace(/\.$/, "").toLowerCase() ?? "";
    return { ...status, dnsName };
  };

  const withdraw = async () => {
    published = undefined;
    known.clear();
    if (!mounted) return;
    const { dnsName } = await readSelf();
    if (!dnsName) throw new ShareProblem("Tailscale is not connected. Open Tailscale and sign in.");
    const handlers = (await readServe())?.Web?.[`${dnsName}:443`]?.Handlers ?? {};
    const ours = mountsOf(mounted);
    const door = handlers[PE_MCP_PATH]?.Proxy;
    if (dnsName === mounted.dnsName)
      for (const [mount, target] of Object.entries(ours))
        if (
          handlers[mount]?.Proxy === target &&
          (mount !== "/" || !door || door === ours[PE_MCP_PATH])
        )
          await tailscale(["serve", "--https=443", `--set-path=${mount}`, "off"]);
    await rm(mountedFile, { force: true });
    mounted = undefined;
  };

  const abandoned = async (target: string | undefined) => {
    const heldPort = target?.includes(TAILNET_DOOR_PREFIX) ? portOf(target) : undefined;
    return heldPort !== undefined && (heldPort === port || !(await listening(heldPort)));
  };

  const publish = async () => {
    const { BackendState, Self: self, User, dnsName } = await readSelf();
    if (BackendState !== "Running" || !self)
      throw new ShareProblem("Tailscale is not connected. Open Tailscale and sign in.");
    if (!dnsName || (self.CapMap && !Object.hasOwn(self.CapMap, "https")))
      throw new ShareProblem(
        "Turn on MagicDNS and HTTPS certificates for your tailnet at https://login.tailscale.com/admin/dns.",
      );
    const login = User?.[self.UserID]?.LoginName;
    const owner = self.Tags?.length || !login ? undefined : { id: self.UserID, login };
    const same =
      published?.port === port &&
      published.dnsName === dnsName &&
      published.owner?.id === owner?.id &&
      published.owner?.login === owner?.login;
    if (!same) await withdraw();
    const current = published ?? {
      port,
      dnsName,
      owner,
      secret: randomBytes(32).toString("base64url"),
    };
    const serve = await readServe();
    const site = `${dnsName}:443`;
    if (serve?.AllowFunnel?.[site])
      throw new ShareProblem(
        "Tailscale Funnel has opened this address to the internet, so Revit is not shared. Turn Funnel off for port 443.",
      );
    if (serve?.TCP?.["443"]?.TCPForward)
      throw new ShareProblem("Another program already uses this computer's Tailscale address.");
    const handlers = serve?.Web?.[site]?.Handlers ?? {};
    const foreign = new Set<string>();
    for (const [mount, target] of Object.entries(mountsOf(current))) {
      const held = handlers[mount];
      if (held && held.Proxy !== target && !(await abandoned(held.Proxy))) foreign.add(mount);
    }
    if (foreign.has(PE_MCP_PATH))
      throw new ShareProblem("Another Pe.Tools on this computer is already sharing Revit.");
    signIn = foreign.size === 0;
    const stale = Object.entries(mountsOf(current)).filter(
      ([mount, target]) => (signIn || mount === PE_MCP_PATH) && handlers[mount]?.Proxy !== target,
    );
    if (stale.length) published = undefined;
    if (stale.length || !mounted) {
      mounted = { port, dnsName, secret: current.secret };
      await writeFile(mountedFile, JSON.stringify(mounted), { mode: 0o600 });
    }
    for (const [mount, target] of stale)
      await tailscale(["serve", "--bg", "--https=443", `--set-path=${mount}`, target]);
    published = current;
  };

  const reconcile = async () => {
    if (closed || !port) return;
    clearTimeout(timer);
    try {
      if (enabled()) await publish();
      else await withdraw();
      problem = null;
    } catch (error) {
      console.warn("Tailscale sharing is not ready", error);
      problem =
        error instanceof ShareProblem
          ? error.message
          : "Tailscale did not accept the change. Check that Tailscale is running and signed in.";
      if (error instanceof ShareProblem)
        await withdraw().catch((failure) =>
          console.warn("Could not withdraw the Tailscale address", failure),
        );
    }
    if ((enabled() || mounted) && !closed)
      timer = setTimeout(() => void serial(reconcile), problem ? 15_000 : 60_000).unref();
  };

  const remember = (id: string, name: string) => {
    const now = new Date();
    const before = devices.find((device) => device.id === id);
    if (before && now.getTime() - Date.parse(before.lastConnectedAt) < 60_000) return;
    devices = [
      { id, name, lastConnectedAt: now.toISOString() },
      ...devices.filter((device) => device.id !== id),
    ].slice(0, 50);
    const text = JSON.stringify(devices);
    void serial(async () => {
      await writeFile(`${devicesFile}.tmp`, text);
      await rename(`${devicesFile}.tmp`, devicesFile);
    }).catch((error) => console.warn("Could not save connected devices", error));
  };

  const identify = async (address: string, owner: Owner): Promise<Owned | null> => {
    const { Node, UserProfile } = whoisSchema.parse(
      parseExact(await tailscale(["whois", "--json", address])),
    );
    if (UserProfile.ID !== owner.id || Node.Tags?.length) return null;
    return {
      kind: "mcp-client",
      label: Node.Name.split(".", 1)[0] || "Tailscale device",
      readOnly: false,
      device: createHash("sha256").update(`pe:tailnet:${Node.StableID}`).digest("hex"),
    };
  };

  const look = (address: string, owner: Owner): Known => {
    const held = known.get(address);
    if (held && Date.now() < held.until) return held;
    const keep = (until: number, device: Promise<Owned | null>): Known => {
      const entry: Known = { until, device, stranger: false };
      known.set(address, entry);
      return entry;
    };
    const entry = keep(
      Date.now() + 600_000,
      identify(address, owner).then(
        (device) => {
          entry.stranger = !device;
          return device;
        },
        (error) => {
          console.warn("Tailscale could not name a connecting device", error);
          if (known.get(address) === entry)
            keep(Date.now() + 15_000, Promise.resolve(null)).stranger = true;
          return null;
        },
      ),
    );
    return entry;
  };

  const ownerAddress = (req: IncomingMessage, at: Published): string | undefined => {
    const { headers } = req;
    const address = single(headers["x-forwarded-for"]);
    return at.owner &&
      enabled() &&
      headers["tailscale-funnel-request"] === undefined &&
      headers["tailscale-user-login"] === at.owner.login &&
      headers["x-forwarded-proto"] === "https" &&
      single(headers["x-forwarded-host"])?.toLowerCase().replace(/:443$/, "") === at.dnsName &&
      headers.origin === undefined &&
      // FOOTGUN: Node's fetch sends sec-fetch-mode, so agents carry it too. Only a browser sends sec-fetch-site.
      headers["sec-fetch-site"] === undefined &&
      address &&
      isIP(address)
      ? address
      : undefined;
  };

  return {
    listening(at: number) {
      port = at;
      return serial(reconcile);
    },
    receive(req: IncomingMessage): "unknown" | "no-sign-in" | "pass" | Promise<void> {
      const [, secret, mount, rest = ""] = DOOR.exec(req.url ?? "") ?? [];
      const at = published;
      if (
        !at ||
        !secret ||
        !isLoopbackPeer(req.socket.remoteAddress) ||
        !timingSafeEqual(Buffer.from(secret), Buffer.from(at.secret))
      )
        return "unknown";
      req.url = `${mount}${rest}`;
      const address = ownerAddress(req, at);
      if (!address || !at.owner) return "pass";
      if (mount !== PE_MCP_PATH)
        return OAUTH_DISCOVERY.test(rest) && !look(address, at.owner).stranger
          ? "no-sign-in"
          : "pass";
      if (req.headers.authorization !== undefined) return "pass";
      return look(address, at.owner).device.then((device) => {
        if (!device || published !== at) return;
        owned.set(req, device);
        remember(device.device, device.label);
      });
    },
    async setEnabled(on: boolean) {
      if (on) {
        await mkdir(stateDir, { recursive: true });
        await writeFile(marker, "");
      } else await rm(marker, { force: true });
      await serial(reconcile);
    },
    status: () => {
      const live = published !== undefined && enabled();
      return {
        enabled: enabled(),
        live,
        problem,
        codes: signIn,
        mcpUrl: live ? `https://${published!.dnsName}${PE_MCP_PATH}` : null,
        account: live ? (published!.owner?.login ?? null) : null,
        devices,
      };
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await serial(withdraw).catch((error) =>
        console.warn("Could not withdraw the Tailscale address", error),
      );
    },
  };
}
