import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { stateMachine } from "../../../tests/isolated-home/storage.ts";
import { dirname as storedParent } from "node:path";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { human, actAs, asCaller } from "./callers.ts";
import { createContributionContent } from "../src/content-catalog.ts";
import { createPluginsHandler } from "../src/plugins-handler.ts";
import {
  bindPackageLifecycle,
  createPackageLifecycle,
  requirePackageEnabled,
} from "../src/package-lifecycle.ts";
import { listPackages } from "../src/packages.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { freezeScript } from "../src/operation-script.ts";
import { readMember } from "../src/settings.ts";
import { servePeRoute } from "@pe/mcps/product-catalog";
import { exportPod, writeZip } from "../src/pod-transfer.ts";
import { importPod } from "./pod-import.ts";
import { scratchPageDescriptors } from "../src/page-libraries.ts";

vi.mock("../src/page-libraries.ts", async (original) => {
  const actual = await original<typeof import("../src/page-libraries.ts")>();
  return { ...actual, scratchPageDescriptors: vi.fn(actual.scratchPageDescriptors) };
});

let root = "";
afterEach(async () => {
  bindPackageLifecycle(undefined);
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

test("unchanged inventory refresh does not republish a Pod", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-unchanged-"));
  const pods = join(root, "Pods");
  await mkdir(join(pods, "circuits/pages/tour"), { recursive: true });
  await writeFile(join(pods, "circuits/pod.json"), '{"id":"circuits"}');
  await writeFile(join(pods, "circuits/pages/tour/index.html"), "<title>Circuits</title>");
  const changed = vi.fn();
  const lifecycle = createPackageLifecycle({
    machine: stateMachine(root),
    changed,
    packages: () => listPackages({ podsRoots: pods }),
  });
  try {
    await lifecycle.ready;
    expect(lifecycle.active("circuits")).toBe(true);
    const publication = lifecycle.packages()[0];
    changed.mockClear();
    await lifecycle.refresh();
    await lifecycle.refresh();
    expect(changed).not.toHaveBeenCalled();
    expect(lifecycle.packages()[0]).toBe(publication);
  } finally {
    await lifecycle.close();
  }
});

test("unchanged unreadable Pods do not revalidate personal content", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-unreadable-"));
  const changed = vi.fn();
  const content = createContributionContent({
    worldRoot: stateFixture(root),
    homeRoot: root,
    decisionsMachine: stateMachine(root),
    packages: async () => ({
      packages: [],
      unreadable: [{ folder: "cloud", message: "Pod folder is unavailable" }],
    }),
    changed,
  });
  try {
    expect((await content.read()).sources?.pages).toMatchObject({
      state: "unknown",
      reason: "cloud: Pod folder is unavailable",
    });
    changed.mockClear();
    await content.lifecycle.refresh();
    await content.lifecycle.refresh();
    await content.settled();
    expect(changed).not.toHaveBeenCalled();
  } finally {
    await content.close();
  }
});

test("an unchanged scratch Page recovers after a transient projection failure", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-page-recovery-"));
  const folder = join(root, "Pages", "hello");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "index.html"), "<title>Hello</title>");
  vi.mocked(scratchPageDescriptors).mockRejectedValueOnce(
    new Error("Page temporarily unavailable"),
  );
  const content = createContributionContent({
    worldRoot: stateFixture(root),
    homeRoot: root,
    decisionsMachine: stateMachine(root),
    packages: async () => ({ packages: [], unreadable: [] }),
  });
  try {
    expect((await content.read()).sources?.pages).toEqual({
      state: "unknown",
      reason: "Page temporarily unavailable",
    });
    await content.lifecycle.refresh();
    const recovered = await content.settled();
    expect(recovered.sources?.pages).toEqual({ state: "ready" });
    expect(recovered.pages).toEqual([expect.objectContaining({ title: "Hello" })]);
  } finally {
    await content.close();
  }
});

test("an unchanged personal Skill recovers after a transient projection failure", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-skill-recovery-"));
  const home = join(root, "home");
  const skill = join(home, "Skills", "personal");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: personal\ndescription: Personal skill\n---\n",
  );
  const world = stateFixture(root);
  const projection = join(world.path, ".agents", "skills");
  await mkdir(join(world.path, ".agents"), { recursive: true });
  await writeFile(projection, "temporarily blocks the projection directory");
  const content = createContributionContent({
    worldRoot: world,
    homeRoot: home,
    decisionsMachine: stateMachine(root),
    packages: async () => ({ packages: [], unreadable: [] }),
  });
  try {
    expect((await content.read()).sources?.skills?.state).toBe("unknown");
    await rm(projection);
    await content.lifecycle.refresh();
    const recovered = await content.settled();
    expect(recovered.sources?.skills?.state).toBe("ready");
    expect(recovered.skills).toContainEqual(expect.objectContaining({ name: "personal" }));
  } finally {
    await content.close();
  }
});

test("an import before initialization finishes becomes active after the initial census", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-early-import-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("LOCALAPPDATA", join(root, "machine"));
  let release = () => {};
  let captured = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const census = new Promise<void>((resolve) => {
    captured = resolve;
  });
  let initial = true;
  const lifecycle = createPackageLifecycle({
    packages: async () => {
      const listing = await listPackages({ podsRoots: join(root, "Pods") });
      if (initial) {
        initial = false;
        captured();
        await hold;
      }
      return listing;
    },
  });
  bindPackageLifecycle(lifecycle);
  await census;
  const archivePath = join(root, "input.zip");
  await writeFile(
    archivePath,
    writeZip(
      new Map([
        ["pod.json", Buffer.from('{"id":"early"}')],
        ["pages/tour/index.html", Buffer.from("<title>Early</title>")],
      ]),
    ),
  );
  const pending = importPod({ archivePath });
  try {
    await vi.waitFor(async () =>
      expect(await readFile(join(root, "Pods/early/pod.json"), "utf8")).toContain("early"),
    );
    expect(lifecycle.initialized()).toBe(false);
    release();
    await pending;
    await lifecycle.ready;
    await lifecycle.refresh();
    expect(lifecycle.inventory().find((p) => p.id === "pod:early")?.status).toBe("active");
  } finally {
    release();
    await pending;
    await lifecycle.close();
  }
});

test("import into a running production-root lifecycle activates Pages and retains export membership", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-running-import-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("LOCALAPPDATA", join(root, "machine"));
  const content = createContributionContent({ worldRoot: stateFixture(root) });
  bindPackageLifecycle(content.lifecycle);
  await content.read();
  const files = new Map<string, Buffer>([
    ["pod.json", Buffer.from('{"id":"imported"}')],
    ["pages/tour/index.html", Buffer.from("<title>Imported</title>")],
  ]);
  const archivePath = join(root, "input.zip");
  await writeFile(archivePath, writeZip(files));
  await importPod({ archivePath });
  const pages = asCaller(human, createPagesHandler(join(root, "Pages"), join(root, "Pods")));
  expect((await pages(new Request("http://host/pages/imported--tour/"))).status).toBe(200);
  const exported = await exportPod({ pod: "imported", archivePath: join(root, "export.zip") });
  expect(exported.members.map((m) => m.path)).toEqual(["pages/tour/index.html", "pod.json"]);
  expect(content.lifecycle.inventory().find((p) => p.id === "pod:imported")?.status).toBe("active");
  await content.lifecycle.setEnabled("pod:imported", false);
  expect((await pages(new Request("http://host/pages/imported--tour/"))).status).toBe(404);
  await content.close();
});
test("public disable removes Page, script, member, catalog and receipted skill; re-enable restores bytes", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-integration-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("LOCALAPPDATA", join(root, "machine"));
  const pods = join(root, "Pods");
  const bytes = {
    "pod.json": '{"id":"sample","entrypoints":[{"sourcePath":"src/Run.cs"}]}',
    "src/Run.cs": "class Run {}",
    "pages/tour/index.html": "<title>Tour</title>",
    "skills/inspect/SKILL.md": "Inspect",
    "settings/input.json": "{}",
  };
  for (const [path, text] of Object.entries(bytes)) {
    await mkdir(join(pods, "sample", path, ".."), { recursive: true });
    await writeFile(join(pods, "sample", path), text);
  }
  const content = createContributionContent({
    worldRoot: stateFixture(root),
    packages: () => listPackages({ podsRoots: pods }),
  });
  bindPackageLifecycle(content.lifecycle);
  const manage = createPluginsHandler(content);
  const pages = asCaller(human, createPagesHandler(join(root, "Pages"), pods));
  const before = await content.read();
  expect(before.packages.map((p) => p.id)).toEqual(["sample"]);
  expect((await pages(new Request("http://host/pages/sample--tour/"))).status).toBe(200);
  const toggle = (enabled: boolean) =>
    actAs(human, () =>
      servePeRoute(
        new Request("http://host/pe/plugins/pod%3Asample", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled }),
        }),
        (req) => manage(req, undefined, { id: "plugin.update", params: { id: "pod:sample" } }),
      ),
    );
  expect((await toggle(false)).status).toBe(200);
  expect((await content.read()).packages).toEqual([]);
  expect(await content.member("member:@sample/settings/input.json")).toBeUndefined();
  expect((await pages(new Request("http://host/pages/sample--tour/"))).status).toBe(404);
  const sourceBundle = {
    files: Object.entries(bytes).map(([path, text]) => ({
      path,
      bytesBase64: Buffer.from(text).toString("base64"),
    })),
  };
  await expect(freezeScript({ sourcePath: "src/Run.cs", sourceBundle })).rejects.toThrow(
    "inactive",
  );
  await expect(
    // effect-edge: island, phase 5
    Effect.runPromise(readMember({ pod: "sample", path: "settings/input.json" })),
  ).rejects.toThrow("inactive");
  expect((await content.read()).skills.some((s) => s.package.id === "sample")).toBe(false);
  expect((await toggle(true)).status).toBe(200);
  expect((await content.read()).skills.some((s) => s.package.id === "sample")).toBe(true);
  expect((await pages(new Request("http://host/pages/sample--tour/"))).status).toBe(200);
  expect(await readFile(join(pods, "sample", "src/Run.cs"), "utf8")).toBe(bytes["src/Run.cs"]);
  await mkdir(join(pods, "new", "pages/tour"), { recursive: true });
  await writeFile(join(pods, "new/pod.json"), '{"id":"new"}');
  await writeFile(join(pods, "new/pages/tour/index.html"), "new");
  await expect
    .poll(async () => {
      try {
        await requirePackageEnabled("new");
        return true;
      } catch {
        return false;
      }
    })
    .toBe(true);
  expect((await pages(new Request("http://host/pages/new--tour/"))).status).toBe(200);
  await content.close();
});

test("Pod JavaScript is never imported and its package contribution still installs", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-plugin-hook-"));
  vi.stubEnv("LOCALAPPDATA", join(root, "machine"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  const pods = join(root, "Pods");
  await mkdir(join(pods, "hook/plugins/x"), { recursive: true });
  await writeFile(join(pods, "hook/pod.json"), '{"id":"hook"}');
  await writeFile(
    join(pods, "hook/plugins/x/index.js"),
    `import { writeFileSync } from "node:fs";
     writeFileSync(${JSON.stringify(join(root, "import-sentinel"))}, "imported");
     export default { setup() {} };`,
  );
  const { createPackageLifecycle } = await import("../src/package-lifecycle.ts");
  const lifecycle = createPackageLifecycle({
    packages: () => listPackages({ podsRoots: pods }),
    machine: stateMachine(storedParent(join(root, "plugins.json"))),
  });
  bindPackageLifecycle(lifecycle);
  await lifecycle.ready;
  try {
    expect(lifecycle.inventory().find((p) => p.id === "pod:hook")?.status).toBe("active");
    expect(lifecycle.packages().map((p) => p.id)).toEqual(["hook"]);
    expect(lifecycle.packages()[0]!.members.some((m) => m.path === "plugins/x/index.js")).toBe(
      true,
    );
    await expect(readFile(join(root, "import-sentinel"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await lifecycle.setEnabled("pod:hook", false);
    expect(lifecycle.packages()).toEqual([]);
    await lifecycle.setEnabled("pod:hook", true);
    expect(lifecycle.packages().map((p) => p.id)).toEqual(["hook"]);
    await lifecycle.refresh();
    await expect(readFile(join(root, "import-sentinel"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await lifecycle.close();
  }
});
