import { feedDep } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  ContentStore,
  FactClock,
  HomesService,
  hostCoreLayer,
  sha256Hex,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { settingOwners } from "@pe/product-catalog/contracts";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { readMachineSettings } from "../src/reads/settings.ts";
import { settle } from "./effect-test.ts";

test("settings discovery reads each available tier once, and first save stamps once before external edits", async ({
  onTestFinished,
}) => {
  const user = process.env.PE_TOOLS_PRODUCT_HOME!;
  const firm = join(user, "..", "firm", "Software", "Pe.Tools");
  const previous = process.env.PE_TOOLS_SHARED_ROOT;
  process.env.PE_TOOLS_SHARED_ROOT = firm;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = previous;
  });
  mkdirSync(user, { recursive: true });
  mkdirSync(join(firm, "Settings"), { recursive: true });
  const path = join(firm, "Settings", "ducts.json");
  const original = '{"designFriction":0.08}';
  writeFileSync(path, original);
  const counts = new Map<string, number>();
  const counted = Layer.effect(
    ContentStore,
    Effect.map(ContentStore, (store) =>
      ContentStore.of({
        ...store,
        read: (at) =>
          store.read(at).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                const key = at.tier + "/" + at.relPath;
                counts.set(key, (counts.get(key) ?? 0) + 1);
                // A second independent desktop file read would return the changed bytes.
                if (key === "firm/Settings/ducts.json" && counts.get(key) === 1)
                  writeFileSync(path, "[]");
              }),
            ),
          ),
      }),
    ),
  ).pipe(Layer.provide(desktopContentStoreLayer({ config: resolveDesktopHostConfig() })));
  const ports = Layer.merge(createInMemoryTestLayer().layer, counted);
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const ctx = await settle(
    Layer.buildWithScope(hostCoreLayer().pipe(Layer.provideMerge(ports)), scope),
  );
  const discover = () =>
    settle(readMachineSettings.pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)));
  const before = await discover();
  for (const [owner, definition] of Object.entries(settingOwners)) {
    if (definition.bindings.length)
      for (const tier of ["user", "firm"])
        expect(counts.get(tier + "/Settings/" + owner + ".json")).toBe(1);
  }
  expect(before.ducts).toMatchObject([
    { tier: "user", home: user, sha256: null },
    { tier: "project", path: null, notFound: expect.any(String) },
    { tier: "firm", path, sha256: sha256Hex(original), json: { designFriction: 0.08 } },
  ]);
  const [home] = await settle(
    Context.get(ctx, ContentStore).homes.pipe(
      Effect.map((rows) => rows.filter((h) => h.tier === "user")),
    ),
  );
  const dep = feedDep.settings("user", "ducts");
  const by = await settle(
    writer({
      caller: { kind: "human", via: "local" },
      requestId: "settings-write",
      readOnly: false,
    }).pipe(Effect.provide(ctx)),
  );
  const clock = Context.get(ctx, FactClock);
  const seq = await settle(clock.last);
  const [written] = await settle(
    Context.get(ctx, HomesService).apply(
      [
        {
          at: { tier: "user", homeId: home!.homeId, relPath: "Settings/ducts.json" },
          bytes: new TextEncoder().encode("{}"),
          expect: { priorSha256: null },
        },
      ],
      by,
    ),
  );
  expect(await settle(clock.moved(seq, [dep]))).toBe(true);
  const facts = () =>
    settle(
      Context.get(ctx, AuthorityDb).read((db) =>
        db
          .select()
          .from(peDbSchema.hostFact)
          .all()
          .filter((row) => JSON.parse(row.payloadJson).dep === dep),
      ),
    );
  const after = await discover();
  expect(after.ducts?.[0]?.json).toEqual({});
  expect(after.ducts?.[2]).toMatchObject({
    sha256: sha256Hex("[]"),
    error: "The file is not a JSON object",
  });
  expect(await facts()).toHaveLength(1);
  await settle(Context.get(ctx, HomesService).undo(written!.seq, by));
  expect((await discover()).ducts?.[0]?.sha256).toBeNull();
  expect(await facts()).toHaveLength(2);
  writeFileSync(after.ducts![0]!.path!, "{");
  await expect.poll(async () => (await facts()).length).toBeGreaterThan(2);
  expect((await discover()).ducts?.[0]).toMatchObject({
    sha256: sha256Hex("{"),
    error: expect.any(String),
  });
});
