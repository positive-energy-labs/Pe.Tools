import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { scriptPodMemberBounds } from "@pe/host-contracts/generated";
import { Refused } from "@pe/host-core";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { mkdtemp, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { bootHost, DOC_KEY, DOC_FENCE, SESSION_ID, rawHttp, jsonReply } from "./action-host.ts";
import {
  freezeScript,
  requireScriptSuccess,
  resolvePodActScript,
  scriptMemberFacts,
} from "../src/operation-script.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bindPodIndex,
  createPodIndex,
  listPackages,
  stopPackageDiscovery,
} from "../src/pod-index.ts";
import { settle } from "./effect-test.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const cleanup: string[] = [];
const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
const prevShared = process.env.PE_TOOLS_SHARED_ROOT;

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
afterEach(async () => {
  bindPodIndex(undefined);
  stopPackageDiscovery();
  closeAllSharedPeDbs();
  if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
  else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
  if (prevShared === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
  else process.env.PE_TOOLS_SHARED_ROOT = prevShared;
  for (const dir of cleanup.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function makeTempHome(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(root);
  const home = join(root, "home");
  const pods = join(home, "Pods");
  const state = join(root, "state");
  await mkdir(pods, { recursive: true });
  process.env.PE_TOOLS_PRODUCT_HOME = home;
  delete process.env.PE_TOOLS_SHARED_ROOT;
  return { root, home, pods, state };
}

describe("operation-script contracts and real in-process Host execution", () => {
  test("resolvePodActScript and freezeScript admit shipped Pods without manifest mode and carry podDirectory", async () => {
    const { pods, state } = await makeTempHome("pe-opscript-shipped-");
    await cp(join(repoRoot, "examples", "pods", "hydronic"), join(pods, "hydronic"), {
      recursive: true,
    });
    const index = createPodIndex({
      machine: stateMachine(state),
      packages: () => listPackages({ podsRoots: pods }),
    });
    bindPodIndex(index);
    await index.ready;
    try {
      const resolved = await resolvePodActScript("script:@hydronic/pages/sizing/Heal.cs");
      expect(resolved).toBeDefined();
      expect(resolved && "problem" in resolved).toBe(false);
      if (resolved && !("problem" in resolved)) {
        expect(resolved.podDirectory).toBe(join(pods, "hydronic"));
        expect(resolved.sourceBundle.files.map((f) => f.path).sort()).toEqual([
          "pages/sizing/Heal.cs",
          "pod.json",
        ]);
      }

      const missing = await resolvePodActScript(
        "script:@hydronic/Heal.cs",
        "page:@hydronic/pages/sizing",
      );
      expect(missing).toEqual({
        problem:
          "script:@hydronic/Heal.cs is no declared script of an admitted package; did you mean /pages/sizing/Heal.cs?",
      });

      const frozen = await freezeScript({
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
      });
      expect(frozen?.podDirectory).toBe(join(pods, "hydronic"));
      expect(frozen?.sourceBundle.files.map((f) => f.path).sort()).toEqual([
        "pages/sizing/Heal.cs",
        "pod.json",
      ]);

      await index.setEnabled("pod:hydronic", false);
      await expect(
        freezeScript({ workspaceKey: "hydronic", sourcePath: "pages/sizing/Heal.cs" }),
      ).rejects.toThrow(/inactive|disabled/i);
      await expect(
        freezeScript({ sourcePath: "pages/sizing/Heal.cs", sourceBundle: frozen!.sourceBundle }),
      ).rejects.toThrow(/inactive|disabled/i);
    } finally {
      await index.close();
    }
  });

  test("freezeScript enforces scriptPodMemberBounds, filters non-compiler files, and scriptMemberFacts keeps exact source evidence", async () => {
    const manifest = JSON.stringify({
      schemaVersion: 2,
      id: "bounds-pod",
      name: "Bounds",
      version: "1.0.0",
      entrypoints: [{ sourcePath: "src/Run.csx" }],
    });
    const runCsx = 'WriteLine("run");';
    const otherCsx = 'WriteLine("other");';
    const helperCs = "public static class Helper {}";

    const frozen = await freezeScript({
      sourcePath: "src/Run.csx",
      podDirectory: "/abs/pods/bounds-pod",
      sourceBundle: {
        files: [
          { path: "pod.json", bytesBase64: b64(manifest) },
          { path: "src/Run.csx", bytesBase64: b64(runCsx) },
          { path: "src/Other.csx", bytesBase64: b64(otherCsx) },
          { path: "src/Helper.cs", bytesBase64: b64(helperCs) },
          { path: "README.md", bytesBase64: b64("not a compiler input") },
        ],
      },
    });
    expect(frozen?.podDirectory).toBe("/abs/pods/bounds-pod");
    expect(frozen?.sourceBundle.files.map((f) => f.path)).toEqual([
      "pod.json",
      "src/Run.csx",
      "src/Other.csx",
      "src/Helper.cs",
    ]);

    const facts = scriptMemberFacts("bounds-pod", frozen!.sourceBundle.files, "src\\Run.csx");
    expect(facts).toEqual([
      { kind: "member", probe: { pod: "bounds-pod", path: "pod.json" }, expected: sha(manifest) },
      { kind: "member", probe: { pod: "bounds-pod", path: "src/Run.csx" }, expected: sha(runCsx) },
      {
        kind: "member",
        probe: { pod: "bounds-pod", path: "src/Helper.cs" },
        expected: sha(helperCs),
      },
    ]);

    await expect(
      freezeScript({
        sourcePath: "src/Run.csx",
        sourceBundle: {
          files: [
            { path: "src/Run.csx", bytesBase64: b64(runCsx) },
            { path: "src/run.csx", bytesBase64: b64(runCsx) },
          ],
        },
      }),
    ).rejects.toThrow(/Duplicate Pod path/);
    await expect(
      freezeScript({
        sourcePath: "src/Run.csx",
        sourceBundle: { files: [{ path: ".env", bytesBase64: b64("SECRET=1") }] },
      }),
    ).rejects.toThrow(/Invalid captured Pod member/);

    const tooMany = Array.from({ length: scriptPodMemberBounds.maxFileCount + 1 }, (_, i) => ({
      path: `src/F${i}.cs`,
      bytesBase64: "",
    }));
    await expect(
      freezeScript({ sourcePath: "src/F0.cs", sourceBundle: { files: tooMany } }),
    ).rejects.toThrow(/file count/i);
  });

  test("requireScriptSuccess distinguishes Succeeded, Cancelled, and error diagnostics", () => {
    expect(() => requireScriptSuccess({ status: "Succeeded" })).not.toThrow();
    try {
      requireScriptSuccess({
        status: "Cancelled",
        diagnostics: [{ severity: "Error", message: "Stopped by caller\nstack line" }],
      });
      expect.unreachable("Expected Cancelled to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).problem).toBe("script.cancelled");
      expect((error as Refused).status).toBe(499);
    }
    try {
      requireScriptSuccess({
        status: "RuntimeFailed",
        diagnostics: [{ severity: "Error", message: "Diameter changed\nat Heal.Execute()" }],
      });
      expect.unreachable("Expected RuntimeFailed to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).problem).toBe("script.failed");
      expect((error as Refused).status).toBe(422);
      expect((error as Refused).message).toBe("Script execution RuntimeFailed: Diameter changed");
    }
  });

  test("Script admission binds the caller, source bytes, model probes and opening across retries", async () => {
    const isolatedRoot = await mkdtemp(join(tmpdir(), "pe-opscript-host-"));
    cleanup.push(isolatedRoot);
    const podsRoot = join(isolatedRoot, "user-home", "Pods");
    await cp(join(repoRoot, "examples", "pods", "hydronic"), join(podsRoot, "hydronic"), {
      recursive: true,
    });
    await mkdir(join(podsRoot, "probe-pod", "src"), { recursive: true });
    await writeFile(
      join(podsRoot, "probe-pod", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "probe-pod",
        name: "Probe Pod",
        version: "1.0.0",
        entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
        for: { title: "Hospital", probes: [{ elementId: 42, uniqueId: "uid-42" }] },
      }),
    );
    await writeFile(
      join(podsRoot, "probe-pod", "src", "Run.cs"),
      "public sealed class Run : PeScriptContainer { public override void Execute() => Result(new { ok = true }); }\n",
    );

    const wireRevisions: number[] = [];
    const wireBudgets: (number | undefined)[] = [];
    let probeMatches = false;
    let mutateProbePodOnProbe = false;
    let dropProbeResponse = false;
    const settledProbes = new Map<string, Record<string, unknown>>();
    const dispatched: Array<{ key: string; requestId: string; body: Record<string, unknown> }> = [];

    const host = await bootHost({
      isolatedRoot,
      exchange: (_sessionId, request) => {
        if (request.method === "GET" && request.path.startsWith("/op/")) {
          if (dropProbeResponse) {
            return Effect.succeed({ status: 503, body: new Uint8Array() });
          }
          const id = request.path.slice("/op/".length);
          const settled = settledProbes.get(id);
          return Effect.succeed(
            settled
              ? jsonReply(settled)
              : jsonReply(
                  {
                    requestId: id,
                    key: "revit.detail.elements",
                    verdict: "refused",
                    code: "UnknownRequest",
                    message: "Unknown request",
                  },
                  404,
                ),
          );
        }
        const raw = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(raw.key ?? raw.operationKey ?? "");
        const requestId = String(raw.requestId ?? randomUUID());
        const opBody = ((raw.body ?? raw.request) as Record<string, unknown> | undefined) ?? {};
        if (opKey !== "host.ops.catalog") {
          wireBudgets.push(request.timeoutMs ?? undefined);
          wireRevisions.push(request.expectedFence?.revisionSequence ?? -1);
          dispatched.push({ key: opKey, requestId, body: opBody });
        }
        if (opKey === "host.ops.catalog") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                hostContractVersion: HOST_CONTRACT_VERSION,
                keys: ["host.ops.catalog", "scripting.execute", "revit.detail.elements"],
              },
            }),
          );
        }
        if (opKey === "revit.detail.elements") {
          const replyPayload = {
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              documentTitle: probeMatches ? "Hospital.rvt" : "WrongModel.rvt",
              entries: [
                {
                  elementId: 42,
                  elementUniqueId: probeMatches ? "uid-42" : "uid-wrong",
                },
              ],
            },
          };
          settledProbes.set(requestId, replyPayload);
          if (dropProbeResponse) {
            return Effect.succeed({ status: 503, body: new Uint8Array() });
          }
          if (mutateProbePodOnProbe) {
            mutateProbePodOnProbe = false;
            host.advanceWithoutEvent(27);
            return Effect.promise(async () => {
              await writeFile(
                join(podsRoot, "probe-pod", "src", "Run.cs"),
                'WriteLine("mutated-after-bind");\n',
              );
              return jsonReply(replyPayload);
            });
          }
          return Effect.succeed(jsonReply(replyPayload));
        }
        if (opKey === "scripting.execute") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                status: "Succeeded",
                output: "ok",
                diagnostics: [],
                revitVersion: "2026",
                targetFramework: "net8.0-windows",
                executionId: requestId,
                data: { rows: [{ elementId: 101, uniqueId: "pipe-1", before: 25, after: 32 }] },
              },
            }),
          );
        }
        return Effect.succeed(jsonReply({ requestId, key: opKey, verdict: "ok", result: {} }));
      },
    });
    const { baseUrl, journal, runs } = host;
    const humanCtx = mintContext({ kind: "human", via: "local" });
    const peaCtx = mintContext({
      kind: "pea",
      context: "ctx-opscript",
      thread: "thread-opscript",
      run: { thread: "thread-opscript", turn: "turn-1" },
    });

    const postAction = async (
      ctxToken: ReturnType<typeof mintContext>,
      id: string,
      input: Record<string, unknown>,
      fence = DOC_FENCE,
    ) =>
      rawHttp(`${baseUrl}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(ctxToken),
        },
        body: JSON.stringify({
          id,
          key: "scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence },
          input,
        }),
      });

    const hydronic = { workspaceKey: "hydronic", sourcePath: "pages/sizing/Heal.cs" };
    const probe = { workspaceKey: "probe-pod", sourcePath: "src/Run.cs" };
    const run = async (input: Record<string, unknown>, caller = humanCtx) => {
      const id = randomUUID();
      const response = await postAction(caller, id, input);
      expect(response.status, response.text).toBe(202);
      return settle(journal.wait(id));
    };
    try {
      await settle(runs.open({ thread: "thread-opscript", turn: "turn-1" }, [], false));
      const human = await run(hydronic);
      expect(human.state).toBe("succeeded");
      const replay = await postAction(humanCtx, human.id, hydronic);
      expect([200, 202], replay.text).toContain(replay.status);
      const conflict = await postAction(humanCtx, human.id, { ...hydronic, rollback: true });
      expect(conflict.status, conflict.text).toBe(409);
      expect(conflict.text).toContain("action.id-reused");
      expect(dispatched).toHaveLength(1);

      const pea = await run({ ...hydronic, suppressDialogs: false }, peaCtx);
      expect(pea.state).toBe("succeeded");
      const podDirectory = join(podsRoot, "hydronic");
      expect(dispatched).toMatchObject([
        { key: "scripting.execute", body: { suppressDialogs: false, podDirectory } },
        { key: "scripting.execute", body: { suppressDialogs: true, podDirectory } },
      ]);
      for (const { body } of dispatched)
        for (const key of ["caller", "holdOrigin", "permissionMode"])
          expect(body).not.toHaveProperty(key);

      expect(await run(probe)).toMatchObject({
        state: "incomplete",
        status: 409,
        error: expect.stringContaining("this Pod is for Hospital"),
      });
      expect(dispatched.slice(2).map((d) => d.key)).toEqual(["revit.detail.elements"]);

      probeMatches = true;
      mutateProbePodOnProbe = true;
      host.advanceWithoutEvent(26);
      expect((await run(probe)).state).toBe("succeeded");
      expect(wireRevisions.slice(3)).toEqual([26, 27]);
      const probePair = dispatched.slice(3);
      expect(probePair.map((d) => d.key)).toEqual(["revit.detail.elements", "scripting.execute"]);
      expect(probePair[0]!.requestId).not.toBe(probePair[1]!.requestId);
      expect(probePair[1]!.body.podDirectory).toBe(join(podsRoot, "probe-pod"));
      const dispatchedFiles = (
        probePair[1]!.body.sourceBundle as { files: Array<{ path: string; bytesBase64: string }> }
      ).files;
      const dispatchedRunCs = dispatchedFiles.find((f) => f.path === "src/Run.cs");
      expect(Buffer.from(dispatchedRunCs!.bytesBase64, "base64").toString("utf8")).toBe(
        "public sealed class Run : PeScriptContainer { public override void Execute() => Result(new { ok = true }); }\n",
      );

      const inline = await run({
        scriptContent: 'WriteLine("inline-preview");',
        rollback: true,
        timeoutSeconds: 300,
      });
      expect(wireBudgets).toEqual([660000, 660000, undefined, undefined, 660000, 360000]);
      expect(inline.state).toBe("succeeded");
      expect(dispatched.slice(5)).toMatchObject([
        { key: "scripting.execute", body: { rollback: true } },
      ]);
      expect(dispatched.at(-1)!.body).not.toHaveProperty("sourceBundle");

      dropProbeResponse = true;
      const beforeLostProbe = dispatched.length;
      const unknownReceipt = await run(probe);
      expect(unknownReceipt.state, JSON.stringify(unknownReceipt)).toBe("unknown");
      expect(dispatched.slice(beforeLostProbe).map((d) => d.key)).toEqual([
        "revit.detail.elements",
      ]);
      dropProbeResponse = false;
      await settle(journal.reconcile(SESSION_ID));
      const recoveredLost = await settle(journal.wait(unknownReceipt.id));
      expect(recoveredLost.state).toBe("incomplete");
      expect(recoveredLost.steps).toHaveLength(1);
      expect(recoveredLost.steps[0]?.state).toBe("succeeded");
      expect(dispatched.slice(beforeLostProbe).map((d) => d.key)).toEqual([
        "revit.detail.elements",
      ]);

      const beforeStale = dispatched.length;
      const staleRes = await postAction(humanCtx, randomUUID(), hydronic, {
        ...DOC_FENCE,
        openId: "open-stale-999",
      });
      expect(staleRes.status, staleRes.text).toBe(409);
      expect(dispatched).toHaveLength(beforeStale);
    } finally {
      retireContext(humanCtx);
      retireContext(peaCtx);
      await host.close();
    }
  }, 60_000);
});
