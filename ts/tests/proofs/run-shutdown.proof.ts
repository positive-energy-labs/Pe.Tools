import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { resolveStateRoot } from "@positive-energy/sdk-client/session-discovery";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { startHost } from "./src/host.ts";
import { prove, ProofError } from "./src/outcome.ts";
import { ADDIN, configurationFor } from "./src/prepare.ts";

test("2026 normal session shutdown records whether a harmless step drained", async (context) => {
  const year = 2026;
  if (process.env.PE_PROOF_DISPATCH === "1") {
    Object.assign(context.task.meta, { year });
    context.skip();
  }
  await prove(
    async (scope) => {
      const sdk = new RevitAgentClient({
        cliBinary: "dotnet",
        cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
        defaultTimeoutMs: 240000,
      });
      scope.cleanup("SDK closes", () => sdk.close());
      const { receipt, refusal } = await sdk.matchSession(
        {
          projectPath: ADDIN,
          revitMajorYear: year,
          configuration: configurationFor(year),
          background: true,
          holderPid: process.pid,
        },
        scope.signal,
      );
      if (!receipt)
        throw new ProofError(
          refusal?.reason === "busy" ? "deferred" : "infrastructure-error",
          refusal?.message ?? "No session",
        );
      const { launchId } = receipt.session;
      scope.cleanup("release the session if still held", async () => {
        const session = await sdk.getSessionStatus(launchId, resolveStateRoot());
        if (!session.stoppedAtUtc && session.hold?.id === receipt.hold.id)
          expect(
            (await sdk.releaseSession(launchId, receipt.hold.id, resolveStateRoot())).released,
          ).toBe(true);
      });
      const host = await startHost({ revit: { launchId } }, scope);
      return {
        sdk,
        host,
        launchId,
        receipt,
        marker: join(scope.evidence, "started"),
        signal: scope.signal,
      };
    },
    async ({ sdk, host, launchId, receipt, marker, signal }) => {
      const current = await sdk.getSessionStatus(launchId, resolveStateRoot());
      expect(current.disposable).toBe(true);
      expect(current.hold?.id).toBe(receipt.hold.id);
      expect(current.lane).toBe("dev");
      const pipe = current.products.find((p) => p.productId === "Pe.Tools")!.pipeName!;
      const docs = await sdk.forPipe(pipe, "Pe.Tools").listDocs(signal);
      expect(docs.documents).toHaveLength(0);
      expect(docs.unsaved ?? []).toHaveLength(0);
      const pending = host
        .fetch("/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal,
          body: JSON.stringify({
            sessionId: launchId,
            language: "cs",
            input: { marker },
            source:
              'System.IO.File.WriteAllText(Arg<string>("marker"),"ready"); System.Threading.Thread.Sleep(1500); Result(42);',
          }),
        })
        .then(async (response) => ({
          at: Date.now(),
          run: (await response.json()) as { status: string; error?: string; runId: string },
        }));
      await Promise.race([
        expect.poll(() => existsSync(marker), { timeout: 45000 }).toBe(true),
        pending.then((result) => {
          throw Error(JSON.stringify(result));
        }),
      ]);
      const requested = Date.now();
      const stopped = await sdk.stopSession(
        { launchId, unsavedPolicy: "refuse", graceSeconds: 60 },
        signal,
      );
      const ended = Date.now();
      const result = await pending;
      console.log(JSON.stringify({ requested, ended, stopped, result }));
      expect(stopped.processStop.confirmedDead).toBe(true);
      expect(stopped.processStop.killed).toBe(false);
      if (result.run.status === "unknown") {
        expect(result.run.error).toContain(result.run.runId + ":1");
        expect(result.run.error).toContain("outcome is unknown");
      } else expect(result.run.status).toBe("succeeded");
    },
  )(context);
});
