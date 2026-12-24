import { decisionsCommands, type DecisionKey } from "@pe/host-contracts/agent";
import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import { ContentStore, hostCoreLayer, type RevitTransport } from "@pe/host-core";
import type { RegisteredRead } from "@pe/host-core/reads";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readDecisionsVerb, recordDecisionVerb } from "../src/decisions-verbs.ts";
import {
  DesktopHostConfig,
  desktopCacheDbPath,
  desktopPeDbPath,
  resolveDesktopHostConfig,
} from "../src/desktop-config.ts";
import { LastPersonLive, lastPersonState, sawPerson } from "../src/last-person.ts";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { settle } from "./effect-test.ts";

interface RevitFake {
  readonly reads: readonly RegisteredRead<any, any>[];
  readonly transport: Layer.Layer<RevitTransport>;
}
const READ = decisionsCommands["decisions.read"].input;
export const RECORD = decisionsCommands["decisions.record"].input;
export const SET_A = "a".repeat(32);
export const FOLDER = "Projects/clinic";
export const human = { kind: "human", via: "local" } as const;

export function shared(
  onTestFinished: (fn: () => void | Promise<void>) => void,
  mount: string = "drive",
) {
  const base = mkdtempSync(join(tmpdir(), "pe-decisions-"));
  const drive = join(base, mount);
  const env = (name: string, value: string) => {
    mkdirSync(value, { recursive: true });
    const old = process.env[name];
    process.env[name] = value;
    onTestFinished(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  };
  env("PE_TOOLS_SHARED_ROOT", join(drive, "Software", "Pe.Tools"));
  const previous = useHomesConfig(undefined);
  onTestFinished(() => {
    useHomesConfig(previous);
  });
  mkdirSync(join(drive, FOLDER), { recursive: true });

  const host = (name: string, revit?: RevitFake) => {
    env("PE_TOOLS_PRODUCT_HOME", join(base, name, "user"));
    env("PE_HOST_RUNTIME_ROOT", join(base, name, "runtime"));
    const config = resolveDesktopHostConfig();
    const cachePath = desktopCacheDbPath(config);
    mkdirSync(join(cachePath, ".."), { recursive: true });
    const reads: string[] = [];
    const counted = Layer.effect(
      ContentStore,
      Effect.map(ContentStore, (store) =>
        ContentStore.of({
          ...store,
          read: (at) => {
            reads.push(at.relPath);
            return store.read(at);
          },
        }),
      ),
    ).pipe(Layer.provide(desktopContentStoreLayer({ config })));
    let scope = Scope.makeUnsafe();
    const boot = () =>
      settle(
        Layer.buildWithScope(
          Layer.mergeAll(LastPersonLive, hostCoreLayer({ reads: revit?.reads })).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                createInMemoryTestLayer().layer,
                counted,
                desktopCacheDbLayer(cachePath),
                DesktopHostConfig.layer(config),
                revit?.transport ?? Layer.empty,
              ),
            ),
          ),
          scope,
        ),
      );
    let ctx: Promise<Awaited<ReturnType<typeof boot>>> | undefined;
    const stop = async () => {
      await settle(Scope.close(scope, Exit.void));
      closeSharedPeDb(desktopPeDbPath(config));
      ctx = undefined;
      scope = Scope.makeUnsafe();
    };
    onTestFinished(stop);
    const run = async <A, E>(effect: Effect.Effect<A, E, any>) =>
      settle(
        Effect.result(effect).pipe(
          Effect.provide((await (ctx ??= boot())) as Context.Context<any>),
        ),
      );
    const record = (
      input: z.input<typeof RECORD>,
      caller: Parameters<typeof recordDecisionVerb>[2] = human,
    ) => run(recordDecisionVerb(RECORD.parse(input), undefined, caller));
    const read = (set = SET_A, key?: DecisionKey, folder = FOLDER) =>
      run(readDecisionsVerb(READ.parse({ folder, set, key }), undefined));
    return {
      context: () => (ctx ??= boot()),
      run,
      record,
      read,
      reads,
      stop,
      cachePath,
      saw: (person: string) => sawPerson(lastPersonState(config), person),
    };
  };
  const store = join(drive, FOLDER, "Pe.Tools", ".pe");
  return { base, drive, store, files: (set: string) => join(store, "decisions", set), host };
}

export const ok = <A, E>(result: {
  readonly _tag: string;
  readonly success?: A;
  readonly failure?: E;
}) => {
  if (result._tag !== "Success") throw Error(`refused: ${JSON.stringify(result.failure)}`);
  return result.success as A;
};
