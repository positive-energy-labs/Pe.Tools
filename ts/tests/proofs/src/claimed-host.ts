import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";

const claimSchema = z.object({ pid: z.number(), port: z.number(), instanceId: z.string() });
const sourceSchema = z.object({ commit: z.string() });
const machineSchema = z.object({
  value: z.object({
    host: z.object({ instanceId: z.string(), process: z.object({ pid: z.number() }) }),
  }),
});

export async function claimedHost(file: string, signal: AbortSignal) {
  const claim = () => claimSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const service = basename(file, ".json");
  const session = `pe-browser-${service}=`;
  const { port } = claim();
  const url = `http://127.0.0.1:${port}`;
  const connect = async (signal: AbortSignal) => {
    const now = claim();
    if (now.port !== port) throw Error(`The Host moved from port ${port} to ${now.port}`);
    const page = await fetch(url, { signal, headers: { accept: "text/html" } });
    const cookie = page.headers
      .getSetCookie()
      .find((each) => each.startsWith(session))
      ?.split(";")[0];
    if (!cookie) throw Error(`No browser session at ${url}: ${page.status}`);
    return { ...now, cookie };
  };
  let link = await connect(signal);
  const instance = {
    get pid() {
      return link.pid;
    },
    url,
    fetch(target: string | URL, init?: RequestInit) {
      const address = new URL(target, url);
      if (address.origin !== url) throw Error(`Unexpected Host ${address.origin}`);
      const headers = new Headers(init?.headers);
      headers.set("cookie", link.cookie);
      headers.set("origin", url);
      headers.set("sec-fetch-site", "same-origin");
      headers.set("X-Pe-Runtime-Service", service);
      return fetch(address, { ...init, headers, redirect: "manual" });
    },
  };
  const build = async (signal: AbortSignal) => {
    const slice = await instance.fetch("/runs/source?ref=ts/apps/host/src/plugin.ts:1", { signal });
    return sourceSchema.parse(await slice.json()).commit;
  };
  const answering = async (signal: AbortSignal) => {
    const reading = await instance.fetch("/pe/reads/value", {
      signal,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
    });
    const text = await reading.text();
    if (!reading.ok) throw Error(`The Host does not name itself yet: ${reading.status} ${text}`);
    return machineSchema.parse(JSON.parse(text)).value.host;
  };
  const commit = await build(signal);
  return {
    instance,
    commit,
    id: () => link.instanceId,
    claimed() {
      try {
        return claim().instanceId;
      } catch {
        return null;
      }
    },
    async renew(signal: AbortSignal) {
      link = await connect(signal);
      const { instanceId, process } = await answering(signal);
      if (instanceId !== link.instanceId || process.pid !== link.pid)
        throw Error(`Host ${instanceId} answers, but the claim still names ${link.instanceId}`);
      const now = await build(signal);
      if (now !== commit) throw Error(`The Host came back as ${now}, not ${commit}`);
    },
  };
}
