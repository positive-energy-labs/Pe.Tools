import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { NodeServices } from "@effect/platform-node";
import { expect, test, vi } from "vite-plus/test";
import { bindFile } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { tierHome } from "@pe/host-internal/settings-files";
import { memoryLanding, RouteWorkspace } from "@pe/runtime";
import { withInvocationContext } from "@pe/runtime/context";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { contentRootsReady } from "../src/content-roots.ts";
import { applyHomeFile, homeFileKind } from "../src/home-apply.ts";
import { hostState } from "../src/host-ownership.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { saveMember } from "../src/settings.ts";
import { homeWriteSource } from "../src/tiered-settings.ts";
import { human } from "./callers.ts";
import { settle } from "./effect-test.ts";
import { removeTestRoot } from "./storage.ts";

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  withInvocationContext({ caller: human }, () =>
    settle(effect.pipe(Effect.provide(NodeServices.layer))),
  );

/**
 * A user home holding `Settings/ducts.json` and a Pod whose id is also `ducts`: both saves land in
 * the one `home_write` log under the same home and owner name.
 */
async function collidingHome() {
  const root = mkdtempSync(join(tmpdir(), "pe-home-write-isolation-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", join(root, "firm"));
  mkdirSync(join(root, "firm"), { recursive: true });
  await contentRootsReady();
  const home = tierHome("user", null).home!;
  mkdirSync(join(home, "Settings"), { recursive: true });
  const settingPath = join(home, "Settings", "ducts.json");
  writeFileSync(settingPath, '{"designFriction":0.07}');
  const pod = join(home, "Pods", "ducts");
  mkdirSync(join(pod, "settings"), { recursive: true });
  writeFileSync(
    join(pod, "pod.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: "ducts",
      name: "Ducts",
      version: "0.1.0",
      entrypoints: [],
    }),
  );
  const memberPath = join(pod, "settings", "a.json");
  writeFileSync(memberPath, '{"a":1}');
  const workspace = new RouteWorkspace({
    registrations: [],
    store: {
      ...memoryLanding(),
      moveState: async () => false,
      getState: async () => null,
      setState: async () => {},
    },
  });
  const timeline = hostTimeline(workspace, async () => []);
  return {
    home,
    pod,
    settingPath,
    memberPath,
    settings: () =>
      timeline.read([bindFile({ home: "user", path: "Settings/ducts.json" })], "human"),
    member: () =>
      timeline.read([bindFile({ home: "pod:ducts", path: "settings/a.json" })], "human"),
    async close() {
      vi.unstubAllEnvs();
      await removeTestRoot(root);
    },
  };
}

test("a Pod named like a settings owner never reaches the /settings Timeline or its undo", async () => {
  const f = await collidingHome();
  try {
    // The collision the log must survive: same home, same owner name.
    expect(dirname(dirname(f.pod))).toBe(f.home);
    const settingFile = homeFileKind.in(hostState().home({ root: f.home, tier: "user" }), [
      "Settings",
      "ducts.json",
    ]);
    const setting = applyHomeFile(
      settingFile,
      '{"designFriction":0.09}',
      sha256Hex(readFileSync(f.settingPath)),
      { place: "ducts settings", home: f.home, owner: "ducts", tier: "user", by: human, at: "t1" },
    );
    if (!setting.ok) throw Error("Expected the setting save to land");
    // The Pod save lands after it, so a Timeline that mixed them would offer the Pod save first.
    const member = await run(
      saveMember({
        pod: "ducts",
        path: "settings/a.json",
        content: '{"a":2}',
        expectedSha256: sha256Hex(readFileSync(f.memberPath)),
      }),
    );

    const settings = await f.settings();
    expect(settings.rows.flatMap((row) => (row.kind === "home-write" ? [row.path] : []))).toEqual([
      f.settingPath,
    ]);
    expect(settings.rows).toHaveLength(1);
    expect(settings.undo).toMatchObject({ home: f.settingPath, sha256: setting.sha256 });
    expect(
      homeWriteSource.rows({ owner: "ducts", homes: [f.home] }).map((row) => row.path),
    ).toEqual([f.settingPath]);

    const pods = await f.member();
    expect(pods.rows.flatMap((row) => (row.kind === "home-write" ? [row.path] : []))).toEqual([
      f.memberPath,
    ]);
    expect(pods.rows).toHaveLength(1);
    expect(pods.undo).toMatchObject({ home: f.memberPath, sha256: member.sha256 });

    // Settings undo restores the setting and leaves the Pod member alone.
    await expect(
      homeWriteSource.step({ home: f.settingPath, sha256: setting.sha256 }, human),
    ).resolves.toMatchObject({ ok: true });
    expect(readFileSync(f.settingPath, "utf8")).toBe('{"designFriction":0.07}');
    expect(readFileSync(f.memberPath, "utf8")).toBe('{"a":2}');
    expect((await f.settings()).undo).toBeNull();

    // Pod undo passes the Pod write door and leaves Settings alone.
    await expect(
      homeWriteSource.step({ home: f.memberPath, sha256: member.sha256 }, human),
    ).resolves.toMatchObject({ ok: true });
    expect(readFileSync(f.memberPath, "utf8")).toBe('{"a":1}');
    expect(readFileSync(f.settingPath, "utf8")).toBe('{"designFriction":0.07}');
  } finally {
    await f.close();
  }
});

test("Pod undo refuses through the Pod door once its member is reached through another casing", async () => {
  const f = await collidingHome();
  try {
    const member = await run(
      saveMember({
        pod: "ducts",
        path: "settings/a.json",
        content: '{"a":2}',
        expectedSha256: sha256Hex(readFileSync(f.memberPath)),
      }),
    );
    // A Pod save names a member with the casing it has on disk (NTFS folds case).
    await expect(
      run(
        saveMember({
          pod: "ducts",
          path: "Settings/a.json",
          content: '{"a":3}',
          expectedSha256: member.sha256,
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('"settings"') });
    expect(readFileSync(f.memberPath, "utf8")).toBe('{"a":2}');

    // A Pod that is no longer there keeps the file: undo reaches it only through the Pod door.
    writeFileSync(join(f.pod, "pod.json"), "not a manifest");
    await expect(
      homeWriteSource.step({ home: f.memberPath, sha256: member.sha256 }, human),
    ).rejects.toThrow();
    expect(readFileSync(f.memberPath, "utf8")).toBe('{"a":2}');
  } finally {
    await f.close();
  }
});
