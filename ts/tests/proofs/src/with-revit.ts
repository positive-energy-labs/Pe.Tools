import {
  startHostInstance,
  type HostInstance,
  type HostInstanceOptions,
} from "@pe/host/scripts/host-instance.ts";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { RevitAgentClient } from "@positive-energy/revit-client/client";
import { resolveStateRoot } from "@positive-energy/revit-client/session-discovery";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "vite-plus/test";
import { proofHost, type ProofHost } from "./host.ts";
import { sourceModel } from "./models.ts";
import { ProofError, prove, type Scope } from "./outcome.ts";
import { openPage } from "./page.ts";
import { ADDIN, configurationFor } from "./prepare.ts";

const PRODUCT = "Pe.Tools";

export interface Want {
  readonly year: number;
  readonly model: string;
  readonly fresh?: boolean;
  readonly screen?: boolean;
  readonly host?: Omit<HostInstanceOptions, "revit" | "sharedRoot">;
}
export type Proof = Awaited<ReturnType<typeof takeRevit>>;

const revitClient = (scope: Scope, launchId?: string) => {
  const client = new RevitAgentClient({
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
    expectedProductId: PRODUCT,
    defaultTimeoutMs: 900_000,
    ...(launchId ? { launchId, productId: PRODUCT } : {}),
  });
  scope.cleanup("the SDK client closes", () => client.close());
  return client;
};

async function matchRevit({ year, fresh, screen }: Want, scope: Scope) {
  const sdk = revitClient(scope);
  const { receipt, refusal } = await sdk.matchSession(
    {
      projectPath: ADDIN,
      revitMajorYear: year,
      configuration: configurationFor(year),
      background: !screen,
      fresh: fresh ?? false,
      holderPid: process.pid,
    },
    scope.signal,
  );
  if (!receipt)
    throw new ProofError(
      refusal?.reason === "busy" ? "deferred" : "infrastructure-error",
      refusal
        ? `${refusal.message}\n${JSON.stringify({ holders: refusal.seatHolders, differences: refusal.differences }, null, 2)}`
        : "session match answered with neither a Revit nor a reason.",
    );
  const { launchId } = receipt.session;
  scope.cleanup(`Revit ${launchId} is released`, async () => {
    const { released, message } = await sdk.releaseSession(
      launchId,
      receipt.hold.id,
      resolveStateRoot(),
    );
    if (!released) throw Error(message);
  });
  return receipt;
}

function watchRevit(client: RevitAgentClient, pid: number, scope: Scope) {
  const expected: RegExp[] = [];
  scope.watch(async () => {
    try {
      process.kill(pid, 0);
    } catch (cause) {
      throw new ProofError("assertion-failed", `Revit ${pid} exited during the proof.`, { cause });
    }
    const { dialogs } = await client.seatDialogs(pid, scope.signal).catch((cause) => {
      throw new ProofError("infrastructure-error", "Revit's windows could not be read.", { cause });
    });
    const open = dialogs.find(
      ({ isModal, title }) => isModal && !expected.some((each) => each.test(title)),
    );
    if (open)
      throw new ProofError(
        "assertion-failed",
        `Revit opened a window nobody expected: ${open.title}\n${open.bodyText}`,
      );
  });
  return (title: RegExp) => void expected.push(title);
}

async function takeRevit(want: Want, scope: Scope) {
  const { signal, evidence, cleanup } = scope;
  const source = await sourceModel(want, scope);
  const match = await matchRevit(want, scope);
  const { launchId, process: revit } = match.session;
  const client = revitClient(scope, launchId);
  const hostFor = async (options: HostInstanceOptions): Promise<HostInstance> => {
    const instance = await startHostInstance(options);
    cleanup(`the Host at ${instance.url} stops`, instance.stop);
    return instance;
  };
  const sharedRoot = mkdtempSync(join(tmpdir(), "pe-proof-shared-"));
  cleanup("the shared folder goes", () => rmSync(sharedRoot, { recursive: true, maxRetries: 10 }));
  mkdirSync(join(sharedRoot, "Software", PRODUCT), { recursive: true });
  const instance = await hostFor({ web: false, ...want.host, sharedRoot, revit: { launchId } });

  const copy = await client.cloneDocument(
    { sourcePath: source.path, openCloned: true },
    { signal },
  );
  const opened = copy.openedDocument;
  if (!opened) throw Error(`Revit copied ${want.model} but did not open it.`);
  cleanup(`the copy of ${want.model} closes`, async () => {
    const now = (await client.listDocs()).documents.find(({ key }) => key.id === opened.key.id);
    const kept = !now
      ? "is no longer open under its key"
      : now.fence.openIncarnationId !== opened.fence.openIncarnationId
        ? "was closed and opened again"
        : !now.isDisposableCopy && "is no longer the SDK's disposable copy";
    if (!now || kept) throw Error(`${copy.targetPath} ${kept}, so the fixture closed nothing.`);
    const closed = await client.closeDocument({
      documentKeyId: now.key.id,
      expectedFence: now.fence,
      saveChanges: false,
    });
    if (!closed.closed || closed.copyNotDeleted)
      throw Error(closed.copyNotDeleted ?? `Revit kept ${copy.targetPath} open.`);
  });
  if (copy.sha256Hex !== source.sha256)
    throw Error(`The copy of ${want.model} is not its source: ${copy.sha256Hex}.`);
  const key = documentKeySchema.parse(opened.key.id);
  const expectWindow = watchRevit(client, revit.pid, scope);
  const host = proofHost(instance, signal, {
    kind: "document",
    key,
    fence: {
      incarnationId: opened.fence.openIncarnationId,
      openId: String(opened.fence.openSequence),
      keyEpoch: opened.fence.keyEpoch ?? 0,
    },
  });

  return {
    revit: { client, launchId, pid: revit.pid, match, expectWindow },
    doc: { key, fence: opened.fence, path: copy.targetPath },
    host,
    peer: async (): Promise<ProofHost> =>
      proofHost(await hostFor({ web: false, sharedRoot: instance.paths.shared }), signal),
    page: (address: string) => openPage(new URL(address, instance.url).href, scope),
    async script<T>(code: string, options: { input?: object; rollback?: boolean } = {}) {
      const { data } = await host.run("scripting.execute", {
        workspaceKey: "default",
        sourceName: "proof.cs",
        scriptContent: code,
        rollback: false,
        ...options,
      });
      return data as T;
    },
    home: instance.paths.home,
    shared: instance.paths.shared,
    evidence,
    signal,
  };
}

export const withRevit = (
  want: Want,
  fn: (proof: Proof) => Promise<void>,
): ((context: TestContext) => Promise<void>) => prove((scope) => takeRevit(want, scope), fn);
