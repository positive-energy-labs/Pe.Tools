import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { bindFile, bindWork, documentKeySchema, workKey } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { settingOwners } from "@pe/mcps/product-contracts";
import { fileWorkRefusal } from "../src/tiered-settings.ts";
import { workTimelineDeps } from "../src/reads/work-timeline.ts";

test("a file binds Work only under a resolved home and with the casing it has on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-file-work-bind-"));
  try {
    await mkdir(join(root, "Settings"));
    await writeFile(join(root, "Settings", "fans.json"), "{}");
    const at = (path: string) => fileWorkRefusal({ home: "user", path }, root);
    expect(at("Settings/fans.json")).toBeNull();
    // NTFS folds case: a second spelling of one file would mint a second Work for it.
    expect(at("Settings/Fans.json")).toMatch(/"fans.json" on disk as "Fans.json"/);
    expect(at("settings/fans.json")).toMatch(/"Settings" on disk as "settings"/);
    // A file (or folder) that does not exist yet binds as spelled.
    expect(at("Settings/ducts.json")).toBeNull();
    expect(at("New/ducts.json")).toBeNull();
    // An unresolved home (a project id no open model maps) refuses at bind.
    expect(fileWorkRefusal({ home: "project:tower", path: "Settings/fans.json" }, null)).toMatch(
      /project:tower home does not resolve/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Timeline read depends on its Works, its document head and every setting tier it reads", () => {
  const doc = documentKeySchema.parse("C:/Models/A.rvt");
  const owners = Object.keys(settingOwners);
  const settings = owners.flatMap((owner) =>
    (["user", "firm", "project"] as const).map((tier) => feedDep.settings(tier, owner)),
  );
  expect(owners.length).toBeGreaterThan(0);

  // A document head names every registered document route's Work there, plus its findings Work,
  // its receipts and the document itself; a file route is never a document member.
  const head = workTimelineDeps({ works: [], document: bindWork("fans", doc) }, [
    "fans",
    "duct-systems",
    "pods",
    "settings",
  ]);
  for (const route of ["fans", "duct-systems", "findings"])
    expect(head).toContain(feedDep.work(workKey(bindWork(route, doc))));
  expect(head).toContain(feedDep.document(doc));
  expect(head).toContain(feedDep.receipts(doc));
  expect(head.some((dep) => dep.startsWith("work:pods/") || dep.startsWith("work:settings/"))).toBe(
    false,
  );

  // A file Work moves with its Work and its file; every tier of every declared owner is read.
  const file = bindFile({ home: "user", path: "Settings/fans.json" });
  const named = workTimelineDeps({ works: [file] }, []);
  expect(named).toEqual(
    expect.arrayContaining([
      feedDep.shell,
      feedDep.work(workKey(file)),
      feedDep.file("user", "Settings/fans.json"),
      ...settings,
    ]),
  );
  expect(named).toHaveLength(3 + settings.length);

  // A file Work's file dep is the fact its watcher publishes: a pod member moves with the Pods home,
  // a firm settings file with the firm directory; a file no watcher covers refuses.
  const member = bindFile({ home: "pod:shelf", path: "pod.json" });
  expect(workTimelineDeps({ works: [member] }, [])).toContain(feedDep.home("pods"));
  const firm = bindFile({ home: "firm", path: "Settings/fans.json" });
  expect(workTimelineDeps({ works: [firm] }, [])).toContain(feedDep.settings("firm", "fans"));
  const unwatched = bindFile({ home: "user", path: "Catalogs/ducts.json" });
  expect(() => workTimelineDeps({ works: [unwatched] }, [])).toThrow("No watcher publishes");
});
