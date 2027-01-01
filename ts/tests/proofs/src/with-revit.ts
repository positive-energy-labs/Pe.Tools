import type { HostInstanceOptions } from "@pe/host/scripts/host-instance.ts";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import type { SessionMatchAction } from "@positive-energy/sdk-client/operator-protocol";
import type { TrackedDocumentSummary } from "@positive-energy/sdk-client/protocol";
import { resolveStateRoot } from "@positive-energy/sdk-client/session-discovery";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { TestContext } from "vite-plus/test";
import { proofHost, startHost, untilListed, type ProofHost } from "./host.ts";
import { sourceModel } from "./models.ts";
import { ProofError, prove, type RevitMatch, type Scope } from "./outcome.ts";
import { openPage } from "./page.ts";
import { ADDIN, configurationFor } from "./prepare.ts";

const PRODUCT = "Pe.Tools";

export const revitMatchOf = (action: SessionMatchAction): RevitMatch =>
  action === "reuse" ? "reused" : action === "reload" ? "reloaded" : "started-fresh";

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
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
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

export async function proofDocuments(
  client: RevitAgentClient,
  launchId: string,
  holdId: string,
  signal: AbortSignal,
) {
  const before = new Set(
    (await client.listDocs(signal)).documents.map((d) => d.fence.openIncarnationId),
  );
  const owned = async () =>
    (await client.listDocs()).documents.filter((d) => !before.has(d.fence.openIncarnationId));
  return async () => {
    const failures: string[] = [];
    for (const doc of (await owned()).reverse()) {
      const session = await client.getSessionStatus(launchId, resolveStateRoot());
      if (!session.disposable || session.hold?.id !== holdId)
        throw Error(
          `The proof no longer owns disposable Revit ${launchId}. No further documents closed.`,
        );
      try {
        const closed = await client.closeDocument({
          documentKeyId: doc.key.id,
          expectedFence: doc.fence,
          saveChanges: false,
        });
        if (!closed.closed || closed.copyNotDeleted)
          failures.push(closed.copyNotDeleted ?? `Revit kept ${doc.key.id} open.`);
      } catch (error) {
        failures.push(String(error));
      }
    }
    for (const doc of await owned()) failures.push(`Still open: ${doc.key.id}`);
    if (failures.length) throw Error(failures.join("\n"));
  };
}

async function takeRevit(want: Want, scope: Scope) {
  const { signal, evidence, cleanup } = scope;
  const hostFor = (options: HostInstanceOptions) => startHost(options, scope);
  const source = await sourceModel(want, scope);
  const match = await matchRevit(want, scope);
  scope.revit(revitMatchOf(match.action));
  const { launchId, process: revit } = match.session;
  const client = revitClient(scope, launchId);
  const folderFor = (use: string) => {
    const made = mkdtempSync(join(realpathSync.native(tmpdir()), `pe-proof-${use}-`));
    cleanup(`${made} goes`, () => rmSync(made, { recursive: true, maxRetries: 10 }));
    return made;
  };
  const folder = folderFor("files");
  const sharedRoot = folderFor("shared");
  mkdirSync(join(sharedRoot, "Software", PRODUCT), { recursive: true });
  const instance = await hostFor({ ...want.host, sharedRoot, revit: { launchId } });

  cleanup(
    "the proof's documents close",
    await proofDocuments(client, launchId, match.hold.id, signal),
  );

  const take = async (opened: TrackedDocumentSummary, path: string) => {
    const key = documentKeySchema.parse(opened.key.id);
    const { openIncarnationId: incarnationId, openSequence, keyEpoch } = opened.fence;
    const fence = { incarnationId, openId: String(openSequence), keyEpoch: keyEpoch ?? 0 };
    await untilListed(instance, { key, fence }, path, signal);
    const host = proofHost(instance, signal, { kind: "document", key, fence });
    return {
      doc: { key, fence: opened.fence, path },
      host,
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
    };
  };

  const copy = await client.cloneDocument({ sourcePath: source.path }, { signal });
  const opened = await client.openDocument(
    { path: copy.targetPath, windowMode: want.screen ? "windowed" : "headless" },
    { signal },
  );
  const main = await take(opened, copy.targetPath);
  if (copy.sha256Hex !== source.sha256)
    throw Error(`The copy of ${want.model} is not its source: ${copy.sha256Hex}.`);
  const expectWindow = watchRevit(client, revit.pid, scope);
  let told = false;

  return {
    revit: { client, launchId, pid: revit.pid, match, expectWindow },
    ...main,
    folder,
    async open(file: string, { detach = false } = {}) {
      const path = resolve(folder, file);
      if (!path.startsWith(folder + sep)) throw Error(`${path} is outside ${folder}.`);
      if (!told)
        console.log(
          `If this proof is killed, free its Revit with: pe-sdk session stop --launch ${launchId} --unsaved discard`,
        );
      told = true;
      const opened = await client.openDocument(
        {
          path,
          openAs: detach ? "detached" : "default",
          writeCentral: !detach,
          windowMode: "headless",
        },
        { signal },
      );
      return take(opened, path);
    },
    peer: async (): Promise<ProofHost> =>
      proofHost(await hostFor({ sharedRoot: instance.paths.shared }), signal),
    page: (address: string) => openPage(new URL(address, instance.url).href, scope),
    home: instance.paths.home,
    shared: instance.paths.shared,
    evidence,
    signal,
  };
}

export const withRevit =
  (want: Want, fn: (proof: Proof) => Promise<void>): ((context: TestContext) => Promise<void>) =>
  async (context) => {
    if (process.env.PE_PROOF_DISPATCH === "1") {
      Object.assign(context.task.meta, { year: want.year, screen: want.screen ?? false });
      context.skip();
    }
    await prove((scope) => takeRevit(want, scope), fn)(context);
  };
