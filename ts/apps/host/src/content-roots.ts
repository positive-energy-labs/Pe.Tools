import {
  homesPatchSchema,
  homesStatusSchema,
  type FirmHome,
  type Home,
} from "@pe/host-contracts/homes";
import {
  homesConfig,
  homesConfigKind,
  noFirmHomeText,
} from "@pe/host-contracts/node/product-paths";
import {
  knownToldHome,
  knownUserRoot,
  resolveHomes,
  resolveProjectHome,
  type FoundHome,
} from "@pe/host-internal/target-homes";
import { isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { patchState } from "./run-files.ts";
import { writeKvJson } from "./pe-db-kv.ts";

import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

type HomesStatus = z.infer<typeof homesStatusSchema>;

export const contentRootsRefreshMs = 30_000;
const contentRootsResolveTimeoutMs = 5_000;
export class ContentHomeUnavailable extends Error {
  readonly code = "pod.home-unavailable";
  readonly status = 503;
  constructor() {
    super(
      "User content home is unavailable. Choose it in Settings › Host › Content homes, or retry when the Documents lookup answers.",
    );
  }
}
type Attempt = { stop: AbortController; expired: boolean; work: Promise<void> };
type RootsListener = (moved: boolean) => void;
type Roots = {
  homes: Map<string, Home[]>;
  firm: FirmHome;
  pointers: Set<string>;
  ready: Promise<void>;
  refresh: () => Promise<void>;
  pending?: Attempt;
  timer?: ReturnType<typeof setInterval>;
  users: number;
  projects: Map<string, Attempt>;
  unavailable: boolean;
  listeners: Set<RootsListener>;
};
const owners = new Map<string, Roots>();

function unavailable(roots: Roots, places: readonly string[], reason: unknown) {
  const told = knownToldHome("firm")?.path;
  const where =
    [
      ...new Set(
        [roots.firm.root, told, ...places].filter((place): place is string => Boolean(place)),
      ),
    ].join(", ") || "C: through Z:";
  const message = `Firm home unavailable at ${where}: ${String(reason)}. Keeping the last good homes, or the user home, while resolution continues.`;
  if (!roots.unavailable) console.warn(message);
  const moved = !roots.unavailable;
  roots.unavailable = true;
  roots.listeners.forEach((listener) => listener(moved));
}

async function bounded(
  work: Promise<void>,
  timeoutMs: number,
  expired: () => void,
  signal: AbortSignal,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = () => {};
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        cancelled = resolve;
        signal.addEventListener("abort", cancelled, { once: true });
        if (signal.aborted) return resolve();
        timer = setTimeout(
          () => {
            expired();
            resolve();
          },
          Math.max(0, timeoutMs),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancelled);
  }
}

function owner() {
  const key = JSON.stringify([
    process.env.PE_TOOLS_PRODUCT_HOME,
    process.env.PE_TOOLS_SHARED_ROOT,
    process.env.PE_TEST_HOME_ROOT,
    homesConfig.path(),
  ]);
  const existing = owners.get(key);
  if (existing) return existing;
  const user = knownUserRoot();
  const current: Roots = {
    homes: new Map(user ? [["", [{ tier: "user", root: user }]]] : []),
    firm: { root: null, looked: [] },
    pointers: new Set(),
    ready: Promise.resolve(),
    refresh: async () => {},
    users: 0,
    projects: new Map(),
    unavailable: false,

    listeners: new Set(),
  };
  current.refresh = () => {
    if (current.pending && !current.pending.expired) return current.pending.work;
    current.pending?.stop.abort();
    for (const [pointer, project] of current.projects)
      if (project.expired) {
        project.stop.abort();
        current.projects.delete(pointer);
      }
    const attempt: Attempt = {
      stop: new AbortController(),
      expired: false,
      work: Promise.resolve(),
    };
    current.pending = attempt;
    let places: readonly string[] = [],
      firm = current.firm;
    const work = resolveHomes([...current.pointers], {
      signal: attempt.stop.signal,
      onPending: (paths) => {
        places = paths;
      },
      onUser: (root) => {
        if (current.pending === attempt && !current.homes.has(""))
          current.homes.set("", [{ tier: "user", root }]);
      },
      onFirm: (found) => {
        firm = found;
      },
    })
      .then((homes) => {
        if (current.pending !== attempt || attempt.stop.signal.aborted) return;
        const moved = current.unavailable || !isDeepStrictEqual(current.homes, homes);
        current.homes = homes;
        current.firm = {
          ...firm,
          root: homes.get("")?.find((home) => home.tier === "firm")?.root ?? null,
        };
        current.unavailable = false;
        current.listeners.forEach((listener) => listener(moved));
      })
      .catch((error) => {
        if (current.pending === attempt && !attempt.stop.signal.aborted)
          unavailable(current, places, error);
      })
      .finally(() => {
        if (current.pending === attempt) current.pending = undefined;
      });
    attempt.work = bounded(
      work,
      contentRootsResolveTimeoutMs,
      () => {
        attempt.expired = true;
        unavailable(current, places, `resolution exceeded ${contentRootsResolveTimeoutMs} ms`);
      },
      attempt.stop.signal,
    );
    return attempt.work;
  };
  owners.set(key, current);
  current.ready = current.refresh();
  return current;
}

export async function contentRootsReady(pointer?: string | null) {
  const started = Date.now(),
    roots = owner();
  await roots.ready;
  if (!pointer || roots.homes.has(pointer)) return;
  roots.pointers.add(pointer);
  if (Date.now() - started >= contentRootsResolveTimeoutMs) return;
  let pending = roots.projects.get(pointer);
  if (!pending) {
    const snapshot = roots.homes,
      homes = snapshot.get("") ?? [];
    const attempt: Attempt = {
      stop: new AbortController(),
      expired: false,
      work: Promise.resolve(),
    };
    roots.projects.set(pointer, attempt);
    attempt.work = resolveProjectHome(
      pointer,
      homes.find((home) => home.tier === "firm")?.root ?? null,
      attempt.stop.signal,
    )
      .then((project) => {
        if (roots.homes !== snapshot || attempt.stop.signal.aborted) return;
        roots.homes.set(pointer, [
          ...homes.filter((home) => home.tier === "user"),
          ...(project ? [{ tier: "project" as const, root: project }] : []),
          ...homes.filter((home) => home.tier === "firm"),
        ]);
      })
      .catch((error) => {
        if (!attempt.stop.signal.aborted) unavailable(roots, [pointer], error);
      })
      .finally(() => {
        if (roots.projects.get(pointer) === attempt) roots.projects.delete(pointer);
      });
    pending = attempt;
  }
  const attempt = pending;
  await bounded(
    attempt.work,
    contentRootsResolveTimeoutMs - (Date.now() - started),
    () => {
      attempt.expired = true;
      unavailable(
        roots,
        [roots.firm.root ?? pointer],
        `project binding exceeded ${contentRootsResolveTimeoutMs} ms`,
      );
    },
    attempt.stop.signal,
  );
}

export async function refreshProjectContent(pointer: string) {
  const roots = owner();
  await roots.pending?.work;
  if (roots.pending?.expired) {
    roots.pending.stop.abort();
    roots.pending = undefined;
  }
  roots.projects.get(pointer)?.stop.abort();
  roots.projects.delete(pointer);
  roots.homes.delete(pointer);
  await contentRootsReady(pointer);
  roots.listeners.forEach((listener) => listener(true));
}

export const contentFirmHome = (): FirmHome => owner().firm;
export function firmHomeStatus():
  | { state: "ready"; root: string }
  | { state: "unknown"; reason: string } {
  const roots = owner();
  if (roots.unavailable) return { state: "unknown", reason: "Firm folder is unavailable." };
  if (roots.firm.root) return { state: "ready", root: roots.firm.root };
  if (roots.pending && !roots.pending.expired)
    return { state: "unknown", reason: "Firm folder did not answer in time." };
  return { state: "unknown", reason: "Firm folder is missing or unreachable." };
}
export function observeContentRoots(listener: RootsListener): () => void {
  const roots = owner();
  roots.listeners.add(listener);
  return () => {
    roots.listeners.delete(listener);
  };
}
export function contentHomesFound(): { homes: FoundHome[]; firmNotice: string | null } {
  const roots = owner();
  return {
    homes: (roots.homes.get("") ?? []).map((home) => ({
      ...home,
      found:
        home.tier === "project"
          ? "pointer"
          : (knownToldHome(home.tier)?.found ?? (home.tier === "user" ? "documents" : "default")),
    })),
    firmNotice: !roots.homes.get("")?.length
      ? new ContentHomeUnavailable().message
      : roots.firm.root
        ? null
        : noFirmHomeText(roots.firm),
  };
}
export function contentHomes(pointer?: string | null): readonly Home[] {
  const roots = owner();
  if (pointer) roots.pointers.add(pointer);
  return roots.homes.get(pointer ?? "") ?? roots.homes.get("") ?? [];
}

async function reresolveContentRoots(): Promise<void> {
  const roots = owner();
  roots.pending?.stop.abort();
  roots.pending = undefined;
  for (const project of roots.projects.values()) project.stop.abort();
  roots.projects.clear();
  roots.firm = { root: null, looked: [] };
  roots.ready = roots.refresh();
  await roots.ready;
}

export function acquireContentRoots() {
  const roots = owner();
  roots.users++;
  if (!roots.timer) {
    roots.timer = setInterval(() => {
      void roots.refresh();
    }, contentRootsRefreshMs);
    roots.timer.unref();
  }
  return {
    ready: roots.ready,
    close: () => {
      if (--roots.users === 0) {
        clearInterval(roots.timer);
        roots.timer = undefined;
        roots.pending?.stop.abort();
        roots.pending = undefined;
        for (const project of roots.projects.values()) project.stop.abort();
        roots.projects.clear();
        if (roots.listeners.size === 0) {
          for (const [k, v] of owners) if (v === roots) owners.delete(k);
        }
      }
    },
  };
}

export async function homesStatus(): Promise<HomesStatus> {
  const config = await homesConfig.refresh();
  const found = contentHomesFound();
  return {
    config,
    homes: found.homes.map((home) => ({ tier: home.tier, path: home.root, found: home.found })),
    firmNotice: found.firmNotice,
  };
}

export async function writeHomesConfig(
  value: unknown,
  config: Pick<DesktopHostConfigValue, "rootPath" | "stateTree"> = resolveDesktopHostConfig(),
): Promise<HomesStatus> {
  const parsed = homesPatchSchema.safeParse(value);
  if (!parsed.success)
    throw Error(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "homes"}: ${issue.message}`)
        .join("; "),
    );
  const next = parsed.data;
  const state = resolve(config.rootPath);
  for (const [tier, path] of Object.entries(next)) {
    if (path == null) continue;
    const away = relative(resolve(path), state);
    if (!away.startsWith("..") && !isAbsolute(away))
      throw Error(
        `The ${tier} home '${path}' holds this machine's state '${state}'; choose a folder outside it.`,
      );
  }
  const stateTree = config.stateTree();
  const file = homesConfigKind.in(stateTree);
  patchState(file, next);
  try {
    writeKvJson(stateTree, "homes", "config", next);
  } catch {}
  await reresolveContentRoots();
  return homesStatus();
}
