import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { join, resolve } from "node:path";
import { expect } from "vite-plus/test";
import { claimedHost } from "./claimed-host.ts";
import { harnessFor } from "./harness-commit.ts";
import type { Restart } from "./host-gap.ts";
import { proofHost, untilListed } from "./host.ts";
import { sourceModel } from "./models.ts";
import type { Scope } from "./outcome.ts";

const identity = `using System.Reflection;
var assembly = System.AppDomain.CurrentDomain.GetAssemblies().Single(a => a.GetName().Name == "Pe.App");
Result(new {
  pid = System.Environment.ProcessId, path = assembly.Location, mvid = assembly.ManifestModule.ModuleVersionId.ToString(),
  commit = assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(a => a.Key == "Pe.Commit").Value
});`;

export async function installedHold(scope: Scope) {
  const { signal, evidence } = scope;
  const root = join(process.env.LOCALAPPDATA!, "Positive Energy/Pe.Tools");
  const link = await claimedHost(join(root, "services/host.json"), signal);
  const { instance, commit } = link;
  const harness = harnessFor(commit);
  const source = await sourceModel({ year: 2026, model: "snowdon-26" }, scope);
  const productId = "Pe.Tools";
  const cliBinary = join(root, "cli/pe-sdk/pe-sdk.exe");
  const sdk = new RevitAgentClient({ cliBinary, cliPrefixArgs: [], defaultTimeoutMs: 240_000 });
  scope.cleanup("SDK closes", () => sdk.close());
  const sourceAddinPath = join(process.env.APPDATA!, "Autodesk/Revit/Addins/2026/PeTools.addin");
  const { session } = await sdk.startSession({
    revitMajorYear: 2026,
    lane: "installed",
    background: true,
    timeoutSeconds: 180,
    products: [{ productId, productSlug: "PeTools", sourceAddinPath }],
  });
  scope.revit("started-fresh");
  const { launchId } = session;
  scope.cleanup(`stop ${launchId}`, async () => {
    const stopped = await sdk.stopSession({ launchId, unsavedPolicy: "discard" });
    if (!stopped.processStop.confirmedDead) throw Error(`Revit ${launchId} did not stop`);
  });
  const client = new RevitAgentClient({
    cliBinary,
    cliPrefixArgs: [],
    launchId,
    productId,
    defaultTimeoutMs: 240_000,
  });
  scope.cleanup("Revit client closes", () => client.close());
  const status = await client.getStatus(signal);
  expect(status.lane).toBe("installed");
  expect(resolve(status.installRoot!)).toBe(root);
  const copy = await client.cloneDocument({ sourcePath: source.path }, { signal });
  expect(copy.sha256Hex).toBe(source.sha256);
  const path = copy.targetPath;
  const opened = await client.openDocument({ path, windowMode: "windowed" }, { signal });
  const disposable = async () => {
    const current = (await client.listDocs()).documents.find(
      ({ fence }) => fence.openIncarnationId === opened.fence.openIncarnationId,
    );
    if (!current?.isDisposableCopy)
      throw Error(`Revit no longer lists a disposable copy at ${path}`);
    return current;
  };
  await disposable();
  scope.cleanup("close the disposable copy", async () => {
    const current = await disposable();
    const close = await client.closeDocument({
      documentKeyId: current.key.id,
      expectedFence: current.fence,
      saveChanges: false,
    });
    if (!close.closed || close.copyNotDeleted) throw Error(close.copyNotDeleted ?? path);
  });
  const key = documentKeySchema.parse(opened.key.id);
  const { openIncarnationId: incarnationId, openSequence, keyEpoch } = opened.fence;
  const fence = { incarnationId, openId: String(openSequence), keyEpoch: keyEpoch ?? 0 };
  await untilListed(instance, { key, fence }, path, signal);
  const host = proofHost(instance, signal, { kind: "document", key, fence });
  const script = async (scriptContent: string) =>
    (
      await host.run("scripting.execute", {
        workspaceKey: "default",
        sourceName: "proof.cs",
        scriptContent,
        rollback: false,
      })
    ).data;
  const loaded = await script(identity);
  console.log(
    "HOLD identity",
    JSON.stringify({ head: commit, harness, loaded, launchId, build: status.buildStamp }),
  );
  expect(loaded).toMatchObject({
    pid: status.process.pid,
    path: join(root, "addins/Pe.App/2026/Pe.App.dll"),
    mvid: expect.stringMatching(/^[a-f0-9-]{36}$/i),
    commit,
  });
  const held = async (signal: AbortSignal) => {
    const { pid, startTimeUtcTicks } = (await client.getStatus(signal)).process;
    const { documents } = await client.listDocs(signal);
    const open = documents.some((each) => each.fence.openIncarnationId === incarnationId);
    return {
      host: link.id(),
      revit: `${pid} started ${startTimeUtcTicks}`,
      document: open ? `${key} open ${incarnationId}` : "no longer open",
    };
  };
  const was = await held(signal);
  const restart: Restart = {
    was,
    hostId: link.claimed,
    async back(signal) {
      await link.renew(signal);
      const now = await held(signal);
      if (now.revit === was.revit && now.document === was.document)
        await untilListed(instance, { key, fence }, path, signal);
      return now;
    },
  };
  return {
    host,
    harness,
    script,
    restart,
    evidence,
    signal,
    doc: { key, path },
    revit: { launchId, match: { action: "installed" } },
  };
}
