import { mapSdkCustody } from "@pe/host-contracts/agent";
import type {
  PublicSessionObservation,
  TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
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
import {
  fakeSdk,
  isolatedRevitState,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { makeRevitOperatorStep } from "../src/local/contributions.ts";
import { RevitOperatorClient } from "../src/local/revit-transport.ts";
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
    read?: readonly PublicSessionObservation[] | null;
    documents?: readonly TrackedDocumentSummary[];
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
    revitState: isolatedRevitState(dir, sdk),
  };
  const none = () => Effect.succeed([]);
  const machine = MachineOwner.layer(
    {
      host: () => Effect.succeed({} as never),
      peers: none,
      sessions: () =>
        Effect.succeed(
          (read ?? []).map((row) => ({ ...row, custody: mapSdkCustody(row.custody) })),
        ),
      documents: () => Effect.succeed(world.documents ?? []),
      holdings: () => Effect.succeed([]),
      attachments: () => Effect.sync(() => world.attachments?.() ?? []),
      years: none,
      update: {
        current: () =>
          ({
            check: null,
            status: null,
            phase: null,
            currentVersion: null,
            planLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
            statusLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
            automatic: false,
            applyRefusal: null,
            pausedVersion: null,
          }) as never,
        refresh: async () => ({}) as never,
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
  const baseLayer = desktopHostLayer(config, {
    ports: {
      authorityDb: { path: join(dir, "pe.db") },
      cacheDb: { path: join(dir, "cache.db") },
      blobs: { rootDir: join(dir, "blobs") },
      ...(world.transport && { revitTransportLayer: world.transport }),
      ...(step && { contributions: { steps: [step] } }),
    },
  });
  const layer = Layer.mergeAll(baseLayer, machine);
  const ctx = await settle(Layer.build(layer).pipe(Scope.provide(scope)));
  if (read) {
    const owner = Context.get(ctx, MachineOwner);
    await settle(owner.start(() => () => {}).pipe(Scope.provide(scope)));
    await expect.poll(() => owner.current().revit.sessions?.length).toBe(read.length);
  }
  const operator = Context.get(ctx, RevitOperatorClient);
  const journal = Context.get(ctx, ActionJournal);
  const identity: RequestIdentityValue = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  };
  const by = await settle(
    writer(identity).pipe(Effect.provideService(RunRegistry, Context.get(ctx, RunRegistry))),
  );
  const commands = instancesExecutors({ config, operator, peaWork: join(dir, "pea-work") });
  return {
    dir,
    sdk,
    operator,
    close,
    makeStep: () => makeRevitOperatorStep(operator),
    machine: () => Context.get(ctx, MachineOwner).current(),
    run: (key: string, input: object, options: { id?: string; wait?: boolean } = {}) =>
      settle(
        journal
          .execute(commands[key]!, input, by, options)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
  };
}
