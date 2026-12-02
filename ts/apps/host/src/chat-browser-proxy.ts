import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import {
  BrowserRouteUnavailable,
  windowsBrowserRoutes,
  type BrowserRoutePolicy,
} from "./browser-routes-policy.ts";

export const browserProxyMarker = "x-pe-browser-proxy";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
  ["168.63.129.16", 32],
] as const)
  blocked.addSubnet(network, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blocked.addSubnet(network, prefix, "ipv6");

const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
const bootstrap = "http://pea-proxy-bootstrap.invalid/";
const realm = "Pea browser";
const challenge = `Basic realm="${realm}"`;
const hopHeaders = [
  "connection",
  "proxy-connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
function forwarded(headers: IncomingHttpHeaders) {
  const result = { ...headers };
  for (const key of [...hopHeaders, ...(headers.connection ?? "").toLowerCase().split(",")])
    delete result[key.trim()];
  return result;
}
class DestinationRefused extends Error {}
type Address = { host: string; family: number; port: number; generation: number };

export async function openBrowserProxy(
  protectedOrigins: () => readonly string[],
  resolve: (name: string) => Promise<LookupAddress[]> = (name) =>
    lookup(name, { all: true, verbatim: true }),
  dial: (address: Address) => Socket = connect,
  decideRoute: BrowserRoutePolicy = windowsBrowserRoutes,
) {
  const slot = `browser-proxy:${randomUUID()}`;
  const password = readCredential(slot, () => randomBytes(32).toString("base64url"));
  const credential = Buffer.from(
    "Basic " + Buffer.from("pea:" + reveal(password)).toString("base64"),
  );
  const sockets = new Set<Socket>();
  const outbound = new Map<Socket, Address>();
  let unwatch: (() => void) | undefined;
  let lastRefusal: string | undefined;
  let authenticated = false;
  let closing = false;
  const admits = (provided: string) => {
    const auth = Buffer.from(provided);
    return auth.length === credential.length && timingSafeEqual(auth, credential);
  };
  const connectDestination = async (url: URL, alive: () => boolean) => {
    const name = hostnameOf(url);
    const protectedNames = new Set(
      protectedOrigins()
        .map((value) => URL.parse(value))
        .filter((value) => value !== null)
        .map(hostnameOf),
    );
    if (protectedNames.has(name))
      throw new DestinationRefused("Pea’s browser cannot reach the host or inference gateway.");
    const namedAddresses = await resolve(name);
    const local = new BlockList();
    const addLocal = (address: string) =>
      local.addAddress(address, isIP(address) === 6 ? "ipv6" : "ipv4");
    for (const row of Object.values(networkInterfaces()).flatMap((rows) => rows ?? []))
      addLocal(row.address.split("%")[0]);
    for (const address of (await Promise.all([...protectedNames].map(resolve))).flat())
      addLocal(address.address);
    const publicAddresses = namedAddresses.filter(({ address, family }) => {
      const type = family === 6 ? "ipv6" : "ipv4";
      return (
        (family === 4 || globalV6.check(address, "ipv6")) &&
        !blocked.check(address, type) &&
        !local.check(address, type)
      );
    });
    if (!publicAddresses.length)
      throw new DestinationRefused(
        "Pea’s browser only connects to public addresses. This destination resolved to a restricted address.",
      );
    try {
      return await decideRoute(({ generation, routes }) => {
        if (closing || !alive()) return undefined;
        const allowed = publicAddresses.find(
          ({ address, family }) => !routes.check(address, family === 6 ? "ipv6" : "ipv4"),
        );
        if (!allowed)
          throw new DestinationRefused(
            "Pea’s browser cannot reach addresses routed through a specific local or office network route.",
          );
        const address = {
          host: allowed.address,
          family: allowed.family,
          port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
          generation,
        };
        const socket = dial(address);
        capture(socket);
        outbound.set(socket, address);
        unwatch ??= decideRoute.subscribe(({ routes }) => {
          for (const [open, target] of outbound) {
            if (!routes || routes.check(target.host, target.family === 6 ? "ipv6" : "ipv4"))
              open.destroy();
          }
        });
        socket.once("close", () => {
          outbound.delete(socket);
          if (!outbound.size) {
            unwatch?.();
            unwatch = undefined;
          }
        });
        return { address, socket };
      });
    } catch (cause) {
      if (cause instanceof BrowserRouteUnavailable)
        throw new DestinationRefused(
          "Pea’s browser cannot check which addresses are on the local or office network.",
        );
      throw cause;
    }
  };
  const reason = (cause: unknown) => {
    if (!(cause instanceof DestinationRefused))
      return "Pea’s browser could not resolve or connect to that address.";
    lastRefusal = cause.message;
    return cause.message;
  };
  const capture = (socket: Socket) => {
    if (closing) return socket.destroy();
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  const server = createServer(async (incoming, reply) => {
    if (!admits(incoming.headers["proxy-authorization"] ?? "")) {
      reply.writeHead(407, { "proxy-authenticate": challenge, connection: "close" }).end();
      return;
    }
    if (!authenticated && incoming.method === "GET" && incoming.url === bootstrap) {
      authenticated = true;
      reply
        .writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
        .end("Pea proxy ready");
      return;
    }
    try {
      const url = URL.parse(incoming.url ?? "");
      if (!url || url.protocol !== "http:" || url.username || url.password)
        throw new DestinationRefused("Pea’s browser proxy requires an HTTP destination.");
      const connection = await connectDestination(url, () => !reply.destroyed);
      if (!connection) return;
      const { address, socket } = connection;
      if (closing || reply.destroyed) return void socket.destroy();
      const upstream = request(
        {
          ...address,
          createConnection: () => socket,
          method: incoming.method,
          path: url.pathname + url.search,
          headers: { ...forwarded(incoming.headers), host: url.host, [browserProxyMarker]: "1" },
        },
        (response) => {
          reply.writeHead(response.statusCode ?? 502, forwarded(response.headers));
          response.on("error", () => reply.destroy());
          response.pipe(reply);
        },
      );
      upstream.setTimeout(30_000, () => upstream.destroy());
      upstream.on("error", () => reply.destroy());
      reply.once("close", () => upstream.destroy());
      incoming.pipe(upstream);
    } catch (cause) {
      reply
        .writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(reason(cause));
    }
  });
  server.on("connection", capture);
  server.on("upgrade", (_incoming, socket) => socket.destroy());
  server.on("connect", async (incoming, client, head) => {
    if (!admits(incoming.headers["proxy-authorization"] ?? "")) {
      client.end(
        `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${challenge}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    try {
      const target = incoming.url ?? "";
      const url = URL.parse("http://" + target);
      if (
        !url ||
        !/^(?:\[[\da-f:.]+\]|[^\s:/?#@\\]+):[0-9]+$/i.test(target) ||
        url.username ||
        url.password
      )
        throw new DestinationRefused("Pea’s browser proxy requires a valid tunnel destination.");
      const connection = await connectDestination(url, () => !client.destroyed);
      if (!connection) return;
      const { socket: upstream } = connection;
      if (closing || client.destroyed) return void upstream.destroy();
      upstream.setTimeout(30_000, () => upstream.destroy());
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } catch (cause) {
      reason(cause);
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Pea browser proxy did not bind");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    bootstrap,
    realm,
    password,
    authenticated: () => authenticated,
    refusal: () => {
      const value = lastRefusal;
      lastRefusal = undefined;
      return value;
    },
    close: () => {
      releaseCredential(slot, password);
      closing = true;
      unwatch?.();
      unwatch = undefined;
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

export type BrowserProxy = Awaited<ReturnType<typeof openBrowserProxy>>;
import { readCredential, releaseCredential, reveal } from "@pe/host-contracts/credential-read";
