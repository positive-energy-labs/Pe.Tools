import {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import { z } from "zod";
import { webBuildStamp } from "./build-stamp.ts";
import { browserAddress, browserHasWindow, reloadSystemAddress } from "../shell/browser-address.ts";
import { currentFixture } from "../shell/fixture-name.ts";
import { createReadFetch } from "./read-fetch.ts";

const readFetch = createReadFetch((...args) => fetch(...args));

const serviceName: string = import.meta.env.PE_RUNTIME_SERVICE;

const contextCode = z.object({ code: z.literal("context.missing") });
const contextRefusal = z.union([
  z.object({ error: contextCode }),
  z.object({ refusal: contextCode }),
]);
const contextReloadKey = "pe.context-reload-at";

export function requestHostReload() {
  if (!browserHasWindow()) return;
  try {
    const previous = sessionStorage.getItem(contextReloadKey);
    const now = Date.now();
    if (previous === null || now - Number(previous) >= 30_000) {
      sessionStorage.setItem(contextReloadKey, String(now));
      reloadSystemAddress();
    }
  } catch (error) {
    console.warn("Host reload could not be throttled", error);
  }
}

function reloadForBuildMismatch(clientBuild: string, hostBuild: string) {
  const key = "pe.build-reload-pairs";
  const pair = `${clientBuild}->${hostBuild}`;
  try {
    const stored = z.array(z.string()).safeParse(JSON.parse(sessionStorage.getItem(key) ?? "[]"));
    const pairs = new Set(stored.success ? stored.data : []);
    if (pairs.has(pair)) return;
    pairs.add(pair);
    sessionStorage.setItem(key, JSON.stringify([...pairs].slice(-16)));
    reloadSystemAddress();
  } catch (error) {
    console.warn("Host reload could not be throttled", error);
  }
}

function checkBuildMismatch(response: Response): boolean {
  if (!browserHasWindow() || !webBuildStamp?.build) return false;
  const hostBuild = response.headers.get("x-pe-web-build");
  if (!hostBuild || hostBuild === webBuildStamp.build) return false;
  reloadForBuildMismatch(webBuildStamp.build, hostBuild);
  return true;
}

export const isMissingHostContext = async (response: Response) =>
  response.status === 403 &&
  contextRefusal.safeParse(
    await response
      .clone()
      .json()
      .catch((error) => {
        console.error("runtime: asynchronous operation failed", error);
        return null;
      }),
  ).success;

let readmitting: Promise<void> | undefined;
const readmit = () =>
  (readmitting ??= new Promise<void>((resolve) => {
    const frame = document.createElement("iframe");
    const done = () => {
      clearTimeout(timer);
      frame.remove();
      readmitting = undefined;
      resolve();
    };
    const timer = setTimeout(done, 10_000);
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.addEventListener("load", done, { once: true });
    frame.addEventListener("error", done, { once: true });
    frame.src = `${browserAddress().origin}/`;
    document.body.append(frame);
  }));

export const hostFetch = (url: string, init?: RequestInit) => sendToHost(url, init, true);

export const explicitHostFetch = (url: string, init?: RequestInit) => sendToHost(url, init, false);

async function sendToHost(url: string, init: RequestInit | undefined, viewed: boolean) {
  if (currentFixture() !== null) throw Error("Requests are unavailable in this example.");
  if (!serviceName) throw new Error("This page has no runtime owner.");
  const headers = new Headers(init?.headers);
  const point = viewed && browserHasWindow() ? browserAddress().searchParams.get("at") : null;
  if (point) headers.set("x-pe-history-point", headers.get("x-pe-history-point") || point);
  headers.set(HOST_RUNTIME_SERVICE_HEADER, serviceName);
  headers.set("x-pe-web-build", webBuildStamp.build);
  const write = (init?.method ?? "GET").toUpperCase() !== "GET";
  if (write && readmitting) await readmitting;
  const response = await readFetch(url, { ...init, headers });
  if (checkBuildMismatch(response)) return response;
  if (!(await isMissingHostContext(response))) return response;
  const again =
    init?.body instanceof ReadableStream
      ? response
      : await readmit().then(() => {
          init?.signal?.throwIfAborted();
          return readFetch(url, { ...init, headers });
        });
  if (checkBuildMismatch(again)) return again;
  if (write && (again === response || (await isMissingHostContext(again)))) requestHostReload();
  return again;
}

export function runtimeFrameUrl(address: string): string {
  if (currentFixture() !== null || !serviceName) return address;
  const bound = new URL(address, browserAddress().href);
  bound.searchParams.set(HOST_RUNTIME_SERVICE_QUERY, serviceName);
  return `${bound.pathname}${bound.search}${bound.hash}`;
}

export function runtimeStreamUrl(url: string): string {
  if (currentFixture() !== null) throw Error("Updates are unavailable in this example.");
  if (!serviceName) throw new Error("This page has no runtime owner.");
  const bound = new URL(url, browserAddress().href);
  bound.searchParams.set(HOST_RUNTIME_SERVICE_QUERY, serviceName);
  return bound.href;
}
