import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { mkdtemp, stateMachine } from "../../../tests/isolated-home/storage.ts";
import {
  bindPackageScanLogger,
  capturePackage,
  isPackageMember,
  listPackages,
} from "../src/packages.ts";
import {
  discoverPackages,
  packageDiscoveryTimeoutMs,
  packagePodWorkTimeoutMs,
  stopPackageDiscovery,
} from "../src/pod-capture.ts";
import { podsDiskSignature } from "../src/pod-disk-signature.ts";
import { createPackageLifecycle } from "../src/package-lifecycle.ts";
import { contentRootsRefreshMs } from "../src/content-roots.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pe-discovery-diagnostics-"));
  const directory = join(root, "probe-folder");
  const member = join(directory, "Run.csx");
  const lines: string[] = [];
  onTestFinished(async () => {
    stopPackageDiscovery();
    bindPackageScanLogger(() => {});
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, "pod.json"), '{"id":"probe"}');
  await fs.writeFile(member, "fixture member");
  const pod = (await listPackages({ podsRoots: root })).packages[0];
  if (!pod) throw Error("Expected admitted fixture Pod");
  bindPackageScanLogger((line) => lines.push(line));
  return { root, directory, member, lines, pod };
}

test("admitted capture wins the same promise race as on main", async () => {
  const { pod } = await fixture();
  const resolved = Promise.resolve("already resolved");
  const captured = capturePackage(pod).then(() => "capture");
  expect(await Promise.race([captured, resolved.then((value) => value)])).toBe("capture");
});

test("listing rejects when reading the requested Pod id throws", async () => {
  const failure = Error("fixture property failure");
  await expect(
    listPackages({
      get packageId(): string {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

test("admitted capture rejects when reading the Pod id throws", async () => {
  const { pod } = await fixture();
  const failure = Error("fixture property failure");
  await expect(
    capturePackage({
      ...pod,
      get id(): string {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

function diagnostics(lines: string[], event: string) {
  const prefix = `Pod discovery ${event} `;
  return lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)));
}

test("a slow child listing records the child deadline at list-children", async () => {
  const { root, directory, lines } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readdir = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    if (args[0] === directory) {
      entered.resolve();
      await release.promise;
    }
    return readdir(...args);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const listed = listPackages({ podsRoots: root, packageId: "probe" });
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(packagePodWorkTimeoutMs);
    // The known-good admission stays listed; the marker only schedules a retry.
    expect((await listed).packages).toEqual([
      expect.objectContaining({ id: "probe", rereadFailure: expect.any(String) }),
    ]);
    expect(diagnostics(lines, "deadline")).toEqual([
      {
        deadline: "child",
        root,
        child: "probe-folder",
        operation: "list-children",
        budgetMs: packagePodWorkTimeoutMs,
      },
    ]);
    expect(diagnostics(lines, "failure")).toEqual([
      {
        root,
        scan: "metadata",
        child: "probe-folder",
        operation: "list-children",
        code: "other",
        elapsedMs: packagePodWorkTimeoutMs,
      },
    ]);
    expect(diagnostics(lines, "refusal")).toEqual([]);
  } finally {
    release.resolve();
  }
});

test("a slow capture byte read records the child deadline at read-member", async () => {
  const { root, member, lines } = await fixture();
  await fs.writeFile(member, "different fixture member");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const file = await open(...args);
    if (args[0] === member) {
      const close = file.close.bind(file);
      vi.spyOn(file, "close").mockImplementation(async () => {
        await close();
        closed.resolve();
      });
      vi.spyOn(file, "read").mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return { bytesRead: 0, buffer: Buffer.alloc(0) };
      });
    }
    return file;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const captured = capturePackage("probe", root);
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(packagePodWorkTimeoutMs);
    // A timed-out re-read serves the last good bytes, not the half-read new ones.
    expect(
      (await captured).memberBundle.files.find((file) => file.path === "Run.csx")?.bytesBase64,
    ).toBe(Buffer.from("fixture member").toString("base64"));
    expect(diagnostics(lines, "deadline")).toEqual([
      {
        deadline: "child",
        root,
        child: "probe-folder",
        operation: "read-member",
        budgetMs: packagePodWorkTimeoutMs,
      },
    ]);
    expect(lines).toContainEqual(
      expect.stringMatching(/^Pod folder scan end .*outcome=incomplete unavailableCount=1$/),
    );
  } finally {
    release.resolve();
    await closed.promise;
  }
});

test.each([
  ["EIO", "EIO"],
  ["private-code", "other"],
])("a capture filesystem error with code %s emits only its allowed code", async (code, allowed) => {
  const { root, member, lines } = await fixture();
  await fs.writeFile(member, "changed member");
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    if (args[0] === member) throw Object.assign(Error("private error text"), { code });
    return open(...args);
  });
  // A transient errno keeps the known-good admission usable.
  await expect(capturePackage("probe", root)).resolves.toMatchObject({
    id: "probe",
    rereadFailure: expect.any(String),
  });
  expect(diagnostics(lines, "failure")).toEqual([
    {
      root,
      scan: "capture",
      child: "probe-folder",
      operation: "read-member",
      code: allowed,
      elapsedMs: expect.any(Number),
    },
  ]);
  expect(diagnostics(lines, "deadline")).toEqual([]);
  expect(lines.join("\n")).not.toContain("private");
  expect(lines).toContainEqual(
    expect.stringMatching(/^Pod folder scan end .*outcome=incomplete unavailableCount=1$/),
  );
});

test("the request deadline records the still-hung root listing", async () => {
  const { root, lines } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readdir = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    if (args[0] === root) {
      entered.resolve();
      await release.promise;
    }
    return readdir(...args);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const refused = expect(
    discoverPackages(
      root,
      async () => ({ packages: [], unreadable: [] }),
      "request",
      (signal) => podsDiskSignature([root], isPackageMember, signal),
    ),
  ).rejects.toMatchObject({ code: "pod.discovery.exceeded" });
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(packageDiscoveryTimeoutMs);
    await refused;
    expect(diagnostics(lines, "deadline")).toEqual([
      {
        deadline: "request",
        roots: [root],
        request: "discoverPackages",
        operation: "list-children",
        budgetMs: packageDiscoveryTimeoutMs,
      },
    ]);
  } finally {
    release.resolve();
  }
});

test("each periodic refresh records a home deadline while the folder stays hung", async () => {
  const { root, lines } = await fixture();
  const shared = join(root, "shared");
  await fs.mkdir(shared);
  const release = Promise.withResolvers<void>();
  const attempts = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
  const calls: Promise<Awaited<ReturnType<typeof listPackages>>>[] = [];
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  const lifecycle = createPackageLifecycle({
    machine: stateMachine(join(root, "host-state")),
    packages: (options) => {
      const call = listPackages({ ...options, podsRoots: [root, shared], wait: "background" });
      calls.push(call);
      return call;
    },
  });
  const budgetMs = packageDiscoveryTimeoutMs - packagePodWorkTimeoutMs;
  try {
    await lifecycle.ready;
    const readdir = fs.readdir;
    const blocked = attempts.values();
    vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
      if (args[0] === shared) {
        blocked.next().value?.resolve();
        await release.promise;
      }
      return readdir(...args);
    });
    await vi.advanceTimersByTimeAsync(contentRootsRefreshMs);
    for (const [index, attempt] of attempts.entries()) {
      if (index > 0) await vi.advanceTimersByTimeAsync(contentRootsRefreshMs - budgetMs);
      await attempt.promise;
      await vi.advanceTimersByTimeAsync(budgetMs);
      await calls[index + 1];
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnostics(lines, "deadline").filter((event) => event.root === shared)).toEqual(
        Array.from({ length: index + 1 }, () => ({
          deadline: "home",
          root: shared,
          wait: "background",
          budgetMs,
        })),
      );
    }
  } finally {
    release.resolve();
    await lifecycle.close();
  }
});

test("500 failing children emit 32 details and one overflow count", async () => {
  const { root, lines } = await fixture();
  await Promise.all(
    Array.from({ length: 499 }, (_, index) => fs.mkdir(join(root, `child-${index}`))),
  );
  const lstat = fs.lstat;
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    if (String(args[0]).endsWith("pod.json"))
      throw Object.assign(Error("private error from lstat"), { code: "EIO" });
    return lstat(...args);
  });
  await listPackages({ podsRoots: root, wait: "background" });
  expect(diagnostics(lines, "failure")).toHaveLength(32);
  expect(diagnostics(lines, "more-failures")).toEqual([{ root, scan: "metadata", count: 468 }]);
  expect(lines).toContainEqual(
    expect.stringMatching(
      /^Pod folder metadata scan end .*outcome=incomplete unavailableCount=500$/,
    ),
  );
  expect(lines).toContainEqual(
    expect.stringMatching(/^Pod folder scan end .*outcome=incomplete unavailableCount=500$/),
  );
});
