import type { ControlledActive } from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  RunRegistry,
  writer,
  type RequestIdentityValue,
  type StepContribution,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vite-plus/test";
import { fakeSdk, type SdkReply } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { makeRevitLaunchStep } from "../src/local/contributions.ts";
import { MachineOwner, type AttachmentRead, type MachineSources } from "../src/machine.ts";
import { settle } from "./effect-test.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

type Ports = NonNullable<NonNullable<Parameters<typeof desktopHostLayer>[1]>["ports"]>;

export const errorOf = (receipt: object) => String("error" in receipt ? receipt.error : "");

export async function sdkHost(
  replies: Record<string, SdkReply>,
  world: {
    read?: readonly ControlledActive[] | null;
    attachments?: () => readonly AttachmentRead[];
    step?: StepContribution;
    transport?: Ports["revitTransportLayer"];
  } = {},
) {
  const { read, step } = world;
  const dir = mkdtempSync(join(tmpdir(), "pe-sdk-host-"));
  const sdk = fakeSdk(dir);
  sdk.say({ replies });
  const config = {
    ...resolveDesktopHostConfig(),
    revitState: {
      kind: "isolated" as const,
      recentsFile: join(dir, "recents.json"),
      sessionFilesRoot: join(dir, "sdk-files"),
      sdkEnv: {
        PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
        PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
        PATH: sdk.path,
      },
    },
  };
  const none = () => Effect.succeed([]);
  const machine = MachineOwner.layer(
    {
      host: () => Effect.succeed({} as never),
      peers: none,
      sessions: () => Effect.succeed(read ?? []),
      documents: () => Effect.succeed({ state: "ok", documents: [] }),
      holdings: none,
      attachments: () => Effect.sync(() => world.attachments?.() ?? []),
      years: none,
      update: {
        current: () => ({ status: "idle" }) as never,
        check: () => Effect.succeed({ status: "idle" } as never),
        observe: () => () => {},
      } as never,
    } satisfies MachineSources,
    { periodMs: 600_000 },
  );
  const scope = Scope.makeUnsafe();
  const close = () => settle(Scope.close(scope, Exit.void));
  cleanup.push(async () => {
    await close();
    closeAllSharedPeDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  const layer = Layer.mergeAll(
    desktopHostLayer(config, {
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
        ...(world.transport && { revitTransportLayer: world.transport }),
        contributions: { steps: [step ?? makeRevitLaunchStep("pe-revit-cli", config)] },
      },
    }),
    machine,
  );
  const ctx = await settle(Layer.build(layer).pipe(Scope.provide(scope)));
  if (read) {
    const owner = Context.get(ctx, MachineOwner);
    await settle(owner.start(() => () => {}).pipe(Scope.provide(scope)));
    await expect.poll(() => owner.current().revit.sessions?.length).toBe(read.length);
  }
  const journal = Context.get(ctx, ActionJournal);
  const identity: RequestIdentityValue = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  };
  const by = await settle(
    writer(identity).pipe(Effect.provideService(RunRegistry, Context.get(ctx, RunRegistry))),
  );
  const commands = instancesExecutors({ config, peaWork: join(dir, "pea-work") });
  return {
    dir,
    sdk,
    close,
    machine: () => Context.get(ctx, MachineOwner).current(),
    run: (key: string, input: object, options: { id?: string; wait?: boolean } = {}) =>
      settle(
        journal
          .execute(commands[key]!, input, by, options)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
  };
}
