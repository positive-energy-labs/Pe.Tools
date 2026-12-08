import { asCaller, human } from "./callers.ts";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { capturePackage, listPackages, onePackage, type PackageListing } from "../src/packages.ts";
import {
  backgroundHomeTimeoutMs,
  discoverPackages,
  packageDiscoveryTimeoutMs,
  packagePodWorkTimeoutMs,
  stopPackageDiscovery,
} from "../src/pod-capture.ts";
import { requireIndexedPackageAvailable, rememberPackageCensus } from "../src/pod-capture.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { setTimeout as realSetTimeout } from "node:timers";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));
const roots: string[] = [];
afterEach(async () => {
  stopPackageDiscovery();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function fixture(phase: "metadata" | "lstat" | "capture" = "metadata") {
  const root = await fs.mkdtemp(join(tmpdir(), "pe-home-isolation-"));
  roots.push(root);
  const homes: [string, string] = [join(root, "A", "Pods"), join(root, "B", "Pods")];
  for (const { home, id } of [
    { home: homes[0], id: "healthy" },
    { home: homes[1], id: "blocked" },
  ]) {
    const folder = join(home, id, "pages", "hello");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(join(home, id, "pod.json"), JSON.stringify({ id }));
    await fs.writeFile(join(folder, "index.html"), `<title>${id}</title>`);
  }
  const admission = await listPackages({ podsRoots: homes });
  if (phase === "capture")
    await fs.writeFile(
      join(homes[1], "blocked", "pages", "hello", "index.html"),
      "capture changed B",
    );
  const pages = asCaller(
    human,
    createPagesHandler([], homes, undefined, undefined, stateTree(root).directory("page-state")),
  );
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const original = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    const typed = !!(args[1] && typeof args[1] === "object" && args[1].withFileTypes);
    if (
      String(args[0]) === homes[1] &&
      ((phase === "capture" && typed) || (phase === "metadata" && !typed))
    ) {
      entered.resolve();
      await release.promise;
    }
    return original(...args);
  });
  if (phase === "lstat") {
    const originalStat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      if (String(args[0]) === homes[1]) {
        entered.resolve();
        await release.promise;
      }
      return originalStat(...args);
    });
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { root, homes, pages, entered, release, admission };
}
async function withinBudget<T>(
  work: Promise<T>,
  entered: Promise<void>,
  release: () => void,
  homeBudget = packageDiscoveryTimeoutMs - packagePodWorkTimeoutMs,
) {
  let result: { value: T } | { error: unknown } | undefined;
  const observed = work.then(
    (value) => {
      result = { value };
    },
    (error) => {
      result = { error };
    },
  );
  await entered;
  // Let native filesystem promises drain before advancing virtual deadline time.
  await new Promise((resolve) => realSetTimeout(resolve, 50));
  // The home budget fires first; what follows it (a kept Pod's answer) is real IO, which a single
  // jump of virtual time would skip past straight to the outer Page deadline.
  await vi.advanceTimersByTimeAsync(homeBudget);
  await new Promise((resolve) => realSetTimeout(resolve, 50));
  await vi.advanceTimersByTimeAsync(packagePodWorkTimeoutMs);
  await new Promise((resolve) => realSetTimeout(resolve, 50));
  return {
    result,
    close: async () => {
      stopPackageDiscovery();
      release();
      await observed;
    },
  };
}

test.each(["Page", "capture"])(
  "rule 1: healthy %s answers while another home's root listing never resolves",
  async (door) => {
    const { homes, pages, entered, release } = await fixture();
    const work =
      door === "Page"
        ? pages(new Request("http://host/pages/healthy--hello/")).then(async (response) => ({
            status: response.status,
            body: await response.text(),
          }))
        : capturePackage("healthy", homes).then((pod) => ({ status: 200, body: pod.id }));
    const probe = await withinBudget(work, entered.promise, () => release.resolve());
    try {
      expect(probe.result).toMatchObject({ value: { status: 200 } });
    } finally {
      await probe.close();
    }
  },
);

test("rule 2: a named census marks its own hung home for retry within the budget, keeping its last good Pod", async () => {
  const { homes, entered, release } = await fixture();
  const work = listPackages({ podsRoots: homes, packageId: "blocked", wait: "background" }).then(
    (listing) => onePackage(listing, "blocked"),
  );
  const probe = await withinBudget(
    work,
    entered.promise,
    () => release.resolve(),
    backgroundHomeTimeoutMs,
  );
  try {
    expect(probe.result).toMatchObject({
      value: {
        id: "blocked",
        rereadFailure: expect.stringContaining(`Home work exceeded ${backgroundHomeTimeoutMs} ms`),
      },
    });
  } finally {
    await probe.close();
  }
});

test("rule 2 control: a hung home's known-good Page answers inside the outer Page deadline", async () => {
  const { pages, entered, release } = await fixture();
  const work = pages(new Request("http://host/pages/blocked--hello/")).then(async (response) => ({
    status: response.status,
    body: await response.text(),
  }));
  const probe = await withinBudget(work, entered.promise, () => release.resolve());
  try {
    expect(probe.result).toMatchObject({
      value: { status: 200, body: expect.stringContaining("<title>blocked</title>") },
    });
  } finally {
    await probe.close();
  }
});

test.each(["metadata", "lstat", "capture"] as const)(
  "rule 3: inventory publishes healthy homes and a reason for hung %s",
  async (phase) => {
    const { homes, entered, release } = await fixture(phase);
    const probe = await withinBudget(
      listPackages({ podsRoots: homes, wait: "background" }),
      entered.promise,
      () => release.resolve(),
      backgroundHomeTimeoutMs,
    );
    try {
      expect(probe.result).toMatchObject({
        value: {
          packages: expect.arrayContaining([
            expect.objectContaining({ id: "healthy" }),
            expect.objectContaining({ id: "blocked", rereadFailure: expect.any(String) }),
          ]),
        },
      });
    } finally {
      await probe.close();
    }
  },
);

test("overlapping views recover B against current A, without recapturing or rolling back A", async () => {
  const { root, homes, release } = await fixture();
  vi.useRealTimers();
  const third = join(root, "C", "Pods");
  await fs.mkdir(third, { recursive: true });
  const overlap = [...homes, third];
  try {
    const [ab, abc] = await Promise.all([
      listPackages({ podsRoots: homes }),
      listPackages({ podsRoots: overlap }),
    ]);
    for (const listing of [ab, abc]) {
      expect(onePackage(listing, "healthy").id).toBe("healthy");
      expect(onePackage(listing, "blocked").rereadFailure).toMatch(/Home work exceeded/);
    }
    const entry = join(homes[0], "healthy", "pages", "hello", "index.html");
    await fs.writeFile(entry, "<title>new A while B is hung</title>");
    const fresh = await listPackages({ podsRoots: homes, packageId: "healthy" });
    expect(
      Buffer.from(
        onePackage(fresh, "healthy").members.find((member) => member.path.endsWith("index.html"))!
          .bytes,
      ).toString(),
    ).toContain("new A");
    release.resolve();
    await vi.waitFor(() => {
      expect(() => requireIndexedPackageAvailable("blocked", homes)).not.toThrow();
      expect(() => requireIndexedPackageAvailable("blocked", overlap)).not.toThrow();
    });
    const opened = vi.spyOn(fs, "open");
    for (const roots of [homes, overlap]) {
      const captured = await capturePackage("healthy", roots);
      expect(
        Buffer.from(
          captured.members.find((member) => member.path.endsWith("index.html"))!.bytes,
        ).toString(),
      ).toContain("new A");
    }
    expect(opened.mock.calls.map(([path]) => String(path))).not.toContain(entry);
  } finally {
    stopPackageDiscovery();
    release.resolve();
  }
}, 20_000);

test("shutdown prevents a late root from recreating a derived view", async () => {
  const { homes, entered, release } = await fixture();
  const work = listPackages({ podsRoots: homes, wait: "background" });
  const probe = await withinBudget(
    work,
    entered.promise,
    () => release.resolve(),
    backgroundHomeTimeoutMs,
  );
  await probe.close();
  await new Promise((resolve) => realSetTimeout(resolve, 30));
  await expect(capturePackage("blocked", homes)).rejects.toThrow("before Pod discovery finishes");
});

test("a derived identity view cannot authorize bytes from a different home generation", async () => {
  const { homes, admission } = await fixture();
  rememberPackageCensus("stale-view", admission);
  await fs.writeFile(join(homes[0], "healthy", "pages", "hello", "index.html"), "new generation");
  await listPackages({ podsRoots: homes[0], packageId: "healthy" });
  expect(() => requireIndexedPackageAvailable("healthy", "stale-view")).toThrow(
    /Home generation changed/,
  );
});

test.each(["metadata", "capture"])(
  "background %s can finish after both request discovery budgets",
  async (phase) => {
    const root = await fs.mkdtemp(join(tmpdir(), "pe-home-background-"));
    roots.push(root);
    const directory = join(root, "slow");
    await fs.mkdir(directory);
    await fs.writeFile(join(directory, "pod.json"), '{"id":"slow"}');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const readdir = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
      const typed = !!(args[1] && typeof args[1] === "object" && args[1].withFileTypes);
      if (String(args[0]) === directory && typed === (phase === "capture")) {
        entered.resolve();
        await release.promise;
      }
      return readdir(...args);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finished = false;
    const work = listPackages({ podsRoots: root, wait: "background" }).finally(() => {
      finished = true;
    });
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(packageDiscoveryTimeoutMs);
      expect(finished).toBe(false);
    } finally {
      release.resolve();
      await expect(work).resolves.toMatchObject({
        unreadable: [],
        packages: [expect.objectContaining({ id: "slow" })],
      });
    }
  },
);

test("a foreground rename wins over a background capture when a neighbor's metadata stalls", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pe-home-background-rename-"));
  roots.push(root);
  const target = join(root, "target");
  const neighbor = join(root, "neighbor");
  for (const [directory, id] of [
    [target, "old"],
    [neighbor, "neighbor"],
  ] as const) {
    await fs.mkdir(directory);
    await fs.writeFile(join(directory, "pod.json"), JSON.stringify({ id }));
  }

  const oldManifestCaptured = Promise.withResolvers<void>();
  const neighborCaptureEntered = Promise.withResolvers<void>();
  const neighborMetadataEntered = Promise.withResolvers<void>();
  const releaseCapture = Promise.withResolvers<void>();
  const releaseMetadata = Promise.withResolvers<void>();
  let foregroundStarted = false;
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]) === join(target, "pod.json") && !foregroundStarted) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        await close();
        oldManifestCaptured.resolve();
      });
    }
    return handle;
  });
  const readdir = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    const typed = !!(args[1] && typeof args[1] === "object" && args[1].withFileTypes);
    if (String(args[0]) === neighbor) {
      if (typed && !foregroundStarted) {
        neighborCaptureEntered.resolve();
        await releaseCapture.promise;
      } else if (!typed && foregroundStarted) {
        neighborMetadataEntered.resolve();
        await releaseMetadata.promise;
      }
    }
    return readdir(...args);
  });

  const background = listPackages({ podsRoots: root, wait: "background" });
  try {
    await Promise.all([oldManifestCaptured.promise, neighborCaptureEntered.promise]);
    await fs.writeFile(join(target, "pod.json"), '{"id":"renamed"}');
    foregroundStarted = true;
    const foreground = listPackages({ podsRoots: root, packageId: "renamed", wait: "request" });
    await neighborMetadataEntered.promise;
    expect((await foreground).packages.map((pod) => pod.id)).toEqual(["renamed"]);

    releaseCapture.resolve();
    expect((await background).packages.map((pod) => pod.id)).toEqual(["renamed"]);
    expect(() => requireIndexedPackageAvailable("renamed", root)).not.toThrow();
  } finally {
    releaseMetadata.resolve();
    releaseCapture.resolve();
    await background;
  }
});

test("a background capture seeds its own generation while foreground metadata is pending", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pe-home-background-seed-"));
  roots.push(root);
  const directory = join(root, "slow");
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, "pod.json"), '{"id":"slow"}');
  const captureEntered = Promise.withResolvers<void>();
  const metadataEntered = Promise.withResolvers<void>();
  const releaseCapture = Promise.withResolvers<void>();
  const releaseMetadata = Promise.withResolvers<void>();
  let foregroundStarted = false;
  let captures = 0;
  const readdir = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    const typed = !!(args[1] && typeof args[1] === "object" && args[1].withFileTypes);
    if (String(args[0]) === directory && typed) {
      captures++;
      captureEntered.resolve();
      await releaseCapture.promise;
    }
    if (String(args[0]) === root && !typed && foregroundStarted) {
      metadataEntered.resolve();
      await releaseMetadata.promise;
    }
    return readdir(...args);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const background = listPackages({ podsRoots: root, wait: "background" });
  let foreground: ReturnType<typeof listPackages> | undefined;
  try {
    await captureEntered.promise;
    foregroundStarted = true;
    foreground = listPackages({ podsRoots: root, wait: "request" });
    await metadataEntered.promise;
    releaseCapture.resolve();
    const seeded = await background;
    expect(onePackage(seeded, "slow").id).toBe("slow");
    expect([...seeded.homeGenerations!.values()]).toEqual([1]);
    expect(() => requireIndexedPackageAvailable("slow", root)).not.toThrow();

    releaseMetadata.resolve();
    const refreshed = await foreground;
    expect(onePackage(refreshed, "slow").id).toBe("slow");
    expect([...refreshed.homeGenerations!.values()]).toEqual([2]);
    expect(captures).toBe(2);
  } finally {
    releaseMetadata.resolve();
    releaseCapture.resolve();
    await background;
    await foreground;
  }
});

test.each([
  ["older metadata finishes after foreground publication", true],
  ["equal unavailable signatures cannot share a background capture", false],
] as const)("%s", async (_name, stallMetadata) => {
  const root = await fs.mkdtemp(join(tmpdir(), "pe-home-publication-"));
  roots.push(root);
  const listing = (id: string): PackageListing => ({
    packages: [
      {
        id,
        name: id,
        version: "1",
        folder: "target",
        directory: join(root, "target"),
        entrypoints: [],
        members: [],
        diagnostics: [],
        contributions: [],
      },
    ],
    unreadable: [],
  });
  const old = listing("old");
  const renamed = listing("renamed");
  const release = Promise.withResolvers<void>();
  const captureStarted = Promise.withResolvers<void>();
  const signature = stallMetadata ? "fresh" : "unavailable";
  let generation = 1;
  const home = (value: number) => ({
    generation: value,
    current: () => generation === value,
    changed: vi.fn(),
  });
  const backgroundHome = home(1);
  const foregroundHome = home(2);
  const background = discoverPackages(
    root,
    async (_roots, signal) => {
      captureStarted.resolve();
      if (!stallMetadata) await release.promise;
      signal.throwIfAborted();
      return old;
    },
    "background",
    async () => {
      if (stallMetadata) await release.promise;
      return stallMetadata ? "stale" : "unavailable";
    },
    undefined,
    undefined,
    undefined,
    backgroundHome,
  );
  try {
    if (!stallMetadata) await captureStarted.promise;
    generation = 2;
    const foreground = discoverPackages(
      root,
      async () => renamed,
      "request",
      async () => signature,
      undefined,
      undefined,
      undefined,
      foregroundHome,
    );
    // Let foreground select while the old capture is pending, even on a broken implementation.
    if (!stallMetadata) {
      await Promise.resolve();
      release.resolve();
    }
    expect(await foreground).toBe(renamed);
    release.resolve();
    expect(await background).toBe(old);
    expect(backgroundHome.changed).not.toHaveBeenCalled();
    expect(foregroundHome.changed).toHaveBeenCalledTimes(1);

    const observe = vi.fn(async () => signature);
    await discoverPackages(root, async () => old, "request", observe);
    expect(observe).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.objectContaining({ listing: renamed, homeGeneration: 2 }),
    );
  } finally {
    release.resolve();
    await background;
  }
});
