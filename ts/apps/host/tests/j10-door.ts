/** The J10 Timeline read as tests drive it: a local human caller on a loopback desktop host. */
import type { DocumentKey } from "@pe/host-contracts/agent";
import { expect } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import type { bootSpaceHost } from "./space-host.ts";

type Host = Awaited<ReturnType<typeof bootSpaceHost>>;
const human = mintContext({ kind: "human", via: "local" });
const ok = async (host: Host, path: string, body: unknown, status = 200) => {
  const res = await host.http(path, body, human);
  expect(res.status, res.text).toBe(status);
  return res.json;
};
export const timeline = async (host: Host, document: DocumentKey) =>
  (await ok(host, "/pe/reads/value", { read: "shell.timeline", args: { document } })).value
    .events as Array<Record<string, any>>;
