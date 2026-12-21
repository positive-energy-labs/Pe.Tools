import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Context, Effect, Exit, Layer, Option, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { CacheBlobStore, sha256Hex } from "@pe/host-core";
import { createCasStore } from "@pe/host-internal/cas";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { localPortsLayer } from "../src/compose.ts";
import {
  desktopBlobsRoot,
  desktopPeDbPath,
  resolveDesktopHostConfig,
} from "../src/desktop-config.ts";
import { applyHome, undoHome, withHomesServices } from "../src/home-apply.ts";
import {
  DesktopBlobStore,
  makeDesktopBlobStore,
  makeDesktopCacheBlobStore,
} from "../src/local/blob-store.ts";
import { effectTest, settle } from "./effect-test.ts";

const directoryLink = (target: string, path: string) => symlinkSync(target, path, "junction");

for (const level of ["root", "blobs", "sha256", "shard", "leaf"] as const) {
  effectTest.skipIf(level === "leaf" && process.platform === "win32", "file symlinks")(
    `a linked cache ${level} cannot publish or reclaim retained evidence`,
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "pe-cache-alias-"))),
          (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
        );
        const retained = join(dir, "retained");
        const authority = makeDesktopBlobStore(retained);
        const bytes = Buffer.from("retained");
        const { sha256 } = yield* authority.put(bytes, true);
        const path = authority.pathOf(sha256);
        const disposable = join(dir, "disposable");
        const cache = makeDesktopCacheBlobStore(disposable);
        // A new address in the same shard would write through a directory alias.
        const other = level === "leaf" ? bytes : Buffer.from("other-37");
        const digest = sha256Hex(other);
        const prefix = sha256.slice(0, 2);
        expect(digest.slice(0, 2)).toBe(prefix);
        const suffix = {
          root: "",
          blobs: "blobs",
          sha256: "blobs/sha256",
          shard: `blobs/sha256/${prefix}`,
          leaf: `blobs/sha256/${prefix}/${sha256}`,
        }[level];
        const link = join(disposable, suffix);
        mkdirSync(dirname(link), { recursive: true });
        if (level === "leaf") symlinkSync(path, link);
        else directoryLink(join(retained, suffix), link);

        // The exact retained root may be a link, but links below it are never storage.
        if (level !== "root") {
          const alias = join(dir, "alias");
          directoryLink(disposable, alias);
          const linked = makeDesktopBlobStore(alias);
          expect(() => linked.getBytes(sha256)).toThrow(/Unexpected link/);
          expect(Exit.isFailure(yield* Effect.exit(linked.put(other, true)))).toBe(true);
        }
        expect(Exit.isFailure(yield* Effect.exit(cache.put(digest, other)))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(cache.remove(sha256)))).toBe(true);
        if (level === "shard") expect(cache.sweep(() => false)).toBe(0);
        else if (level === "leaf") expect(cache.sweep(() => false)).toBe(1);
        else expect(() => cache.sweep(() => false)).toThrow(/Unexpected link/);
        expect(readFileSync(path)).toEqual(bytes);
        if (level !== "leaf") expect(authority.getBytes(digest)).toBeNull();
      }),
  );
}

test.each(["product", "service", "override", "linked override"])(
  "the configured %s root keeps existing and new evidence readable through the desktop ports",
  async (placement) => {
    const dir = mkdtempSync(join(process.env.PE_TEST_HOME_ROOT!, "retained-"));
    const saved = process.env.PE_TOOLS_PRODUCT_HOME!;
    const product = join(dir, "product");
    mkdirSync(product);
    directoryLink(product, join(dir, "linked-product"));
    process.env.PE_TOOLS_PRODUCT_HOME = join(dir, "linked-product");
    try {
      const config = resolveDesktopHostConfig(["--no-revit"]);
      const override = placement.includes("override") ? join(dir, "override") : undefined;
      const root = override ?? desktopBlobsRoot(config);
      const bytes = Buffer.from("prior observation");
      const ref = await settle(makeDesktopBlobStore(root).put(bytes, true));
      if (placement === "service" || placement === "linked override") {
        const moved = join(dir, "moved");
        renameSync(root, moved);
        directoryLink(moved, root);
      }
      const physical = createCasStore(realpathSync(root));
      try {
        await settle(
          Effect.scoped(
            Effect.gen(function* () {
              const ports = yield* Layer.build(
                localPortsLayer(config, { blobs: { rootDir: override } }),
              );
              const authority = Context.get(ports, DesktopBlobStore);
              const cache = Context.get(ports, CacheBlobStore);
              const { sha256 } = ref;
              expect(createCasStore(root).has(sha256)).toBe(true);
              expect(authority.getBytes(sha256)).toEqual(bytes);
              expect(yield* authority.get(sha256)).toEqual(Option.some(new Uint8Array(bytes)));
              expect(yield* authority.stat(sha256)).toEqual(Option.some(ref));
              expect(Buffer.concat(yield* Stream.runCollect(authority.stream(sha256)))).toEqual(
                bytes,
              );
              const next = Buffer.from("new observation");
              yield* authority.put(next, true);
              expect(physical.getBytes(sha256Hex(next))).toEqual(next);
              expect(physical.getBytes(sha256)).toEqual(bytes);
              yield* cache.put(sha256, bytes);
              yield* cache.remove(sha256);
              expect(physical.getBytes(sha256)).toEqual(bytes);
              writeFileSync(physical.pathOf(sha256), Buffer.alloc(bytes.length));
              expect(Exit.isFailure(yield* Effect.exit(authority.get(sha256)))).toBe(true);
              yield* authority.put(bytes, true);
              expect(authority.getBytes(sha256)).toEqual(bytes);
            }),
          ),
        );
      } finally {
        closeSharedPeDb(desktopPeDbPath(config));
      }
    } finally {
      process.env.PE_TOOLS_PRODUCT_HOME = saved;
    }
  },
);

test("standalone Home save and undo use prior bytes through a linked state/blobs root", async () => {
  const config = resolveDesktopHostConfig(["--no-revit"]);
  const machine = config.stateTree();
  const home = process.env.PE_TOOLS_PRODUCT_HOME!;
  const file = { root: home, tier: "user", path: join(home, "Settings", "storage.json") } as const;
  const identity = {
    requestId: "linked-home",
    caller: { kind: "human", via: "local" },
    readOnly: false,
  } as const;
  const root = join(machine.state, "blobs");
  const target = join(dirname(home), "retained-home");
  const original = '{"n":1}';
  mkdirSync(dirname(file.path), { recursive: true });
  writeFileSync(file.path, original);
  mkdirSync(machine.state, { recursive: true });
  mkdirSync(target);
  directoryLink(target, root);
  try {
    await withHomesServices(undefined, machine, home, async (services) => {
      const saved = await applyHome(services, file, '{"n":2}', sha256Hex(original), identity);
      if (!saved.ok) throw saved.refused;
      expect(createCasStore(target).getBytes(sha256Hex(original))).toEqual(Buffer.from(original));
      expect(readFileSync(file.path, "utf8")).toBe('{"n":2}');
      expect((await undoHome(services, saved.value.seq, identity)).ok).toBe(true);
      expect(readFileSync(file.path, "utf8")).toBe(original);
    });
  } finally {
    closeSharedPeDb(join(machine.state, "pe.db"));
  }
});
