/**
 * Real-filesystem, real-Effect tests for `operation-script.ts` and shipped Pod Page callers:
 * - Single-pass `freezeScript` capture from workspace (returns `sourceBundle` + `podDirectory`,
 *   respects `scriptPodMemberBounds`, rejects duplicates/invalid members and disabled Pods).
 * - `scriptMemberFacts` source evidence includes manifest, project, `.cs` helpers, and selected `.csx`,
 *   excluding unselected `.csx`.
 * - `runPodScript` runs model probes (`revit.detail.elements` with `probeRequestId`), refuses
 *   `wrong-model`, preserves `requestId`, and avoids re-capturing an already-sealed `sourceBundle`.
 * - `resolvePodActScript` admits shipped `examples/pods/` without manifest `mode` and returns
 *   `sourceBundle` + `podDirectory`.
 * - `requireScriptSuccess` maps `Succeeded`, `Cancelled`, and `RuntimeFailed` diagnostics cleanly.
 * - Shipped `examples/pods/hydronic/pages/sizing/index.html` runs `Heal.cs` once via `pe.script`
 *   (never `pe.diff`), uses script result `rows` for before/after, performs independent readback,
 *   and refuses a changed opening before dispatch.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { documentKeySchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { scriptPodMemberBounds } from "@pe/host-contracts/generated";
import {
  HomeRead,
  Refused,
  RequestIdentity,
  RevitRead,
  WorkRead,
  type BindContext,
  type RequestIdentityValue,
  type RevitFleet,
  type StepRunner,
  type Writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { mkdtemp, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import {
  freezeScript,
  requireScriptSuccess,
  resolvePodActScript,
  runPodScript,
  scriptMemberFacts,
} from "../src/operation-script.ts";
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

const DOC_ACT: DocumentActTarget = {
  key: documentKeySchema.parse("fixture:hydronic-model"),
  fence: { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 },
};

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

function makeStepRunner(handler: (step: Parameters<StepRunner["native"]>[0]) => unknown): {
  step: StepRunner;
  calls: Parameters<StepRunner["native"]>[0][];
} {
  const calls: Parameters<StepRunner["native"]>[0][] = [];
  const step: StepRunner = {
    native: (req) => {
      calls.push(req);
      return Effect.succeed({
        stepId: req.requestId ?? `step-${calls.length}`,
        ranOn: null,
        evidence: null,
        outcome: { kind: "succeeded", result: handler(req) },
      });
    },
    contributed: () =>
      Effect.fail(new Refused({ problem: "unsupported", message: "unused", status: 500 })),
    confirm: () => Effect.void,
  };
  return { step, calls };
}

describe("operation-script single-pass capture, probes, and shipped Pods", () => {
  test("resolvePodActScript and freezeScript admit shipped Pods without manifest mode and carry podDirectory", async () => {
    const { pods, state } = await makeTempHome("pe-opscript-shipped-");
    for (const folder of ["hydronic", "snowdon-circuits", "snowdon-ducts", "document-profiler"]) {
      await cp(join(repoRoot, "examples", "pods", folder), join(pods, folder), { recursive: true });
    }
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
        expect(resolved.mode).toBeUndefined();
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

      // Single-pass workspace capture returns filtered compiler inputs and podDirectory.
      const frozen = await freezeScript({
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
      });
      expect(frozen?.podDirectory).toBe(join(pods, "hydronic"));
      expect(frozen?.sourceBundle.files.map((f) => f.path).sort()).toEqual([
        "pages/sizing/Heal.cs",
        "pod.json",
      ]);

      // Disabled Pod is refused on both workspace capture and supplied-bundle freeze.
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
    const readme = "not a compiler input";

    const frozen = await freezeScript({
      sourcePath: "src/Run.csx",
      podDirectory: "/abs/pods/bounds-pod",
      sourceBundle: {
        files: [
          { path: "pod.json", bytesBase64: b64(manifest) },
          { path: "src/Run.csx", bytesBase64: b64(runCsx) },
          { path: "src/Other.csx", bytesBase64: b64(otherCsx) },
          { path: "src/Helper.cs", bytesBase64: b64(helperCs) },
          { path: "README.md", bytesBase64: b64(readme) },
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

    // Case-colliding duplicate and disallowed member paths are rejected.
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

    // File count exceeding generated scriptPodMemberBounds is rejected.
    const tooMany = Array.from({ length: scriptPodMemberBounds.maxFileCount + 1 }, (_, i) => ({
      path: `src/F${i}.cs`,
      bytesBase64: "",
    }));
    await expect(
      freezeScript({ sourcePath: "src/F0.cs", sourceBundle: { files: tooMany } }),
    ).rejects.toThrow(/file count/i);
  });

  test("runPodScript preserves model probes, replay request ids, and skips redundant disk capture for sealed bundles", async () => {
    const manifest = JSON.stringify({
      schemaVersion: 2,
      id: "probe-pod",
      name: "Probe",
      version: "1.0.0",
      entrypoints: [{ sourcePath: "src/Run.cs" }],
      for: { title: "Snowdon", probes: [{ elementId: 42, uniqueId: "uid-42" }] },
    });
    const sealedBundle = {
      files: [
        { path: "pod.json", bytesBase64: b64(manifest) },
        {
          path: "src/Run.cs",
          bytesBase64: b64(
            "public sealed class Run : PeScriptContainer { public override void Execute() {} }",
          ),
        },
      ],
    };

    // Even with no Pod on disk (and pointing at a non-existent home), a pre-sealed bundle runs
    // directly to the probe and scripting.execute without re-capturing or re-checking disk.
    const missingHome = join(tmpdir(), `pe-opscript-none-${Date.now()}`);
    process.env.PE_TOOLS_PRODUCT_HOME = missingHome;

    // 1. Wrong model probe refuses 409 wrong-model before scripting.execute.
    const wrong = makeStepRunner(() => ({
      documentTitle: "OtherModel",
      entries: [{ elementId: 42, elementUniqueId: "uid-other" }],
    }));
    await expect(
      settle(
        runPodScript(
          wrong.step,
          { act: DOC_ACT, sessionId: "sess-1" },
          { sourcePath: "src/Run.cs", sourceBundle: sealedBundle, podDirectory: "/pods/probe-pod" },
          "req-exec-1",
          "req-probe-1",
        ),
      ),
    ).rejects.toMatchObject({ problem: "wrong-model", status: 409 });
    expect(wrong.calls).toHaveLength(1);
    expect(wrong.calls[0]).toMatchObject({
      key: "revit.detail.elements",
      via: "scripting.execute",
      requestId: "req-probe-1",
    });

    // 2. Matching probe dispatches scripting.execute with exact requestId and sealed body.
    const right = makeStepRunner((req) =>
      req.key === "revit.detail.elements"
        ? { documentTitle: "Snowdon", entries: [{ elementId: 42, elementUniqueId: "uid-42" }] }
        : { status: "Succeeded", output: "ok" },
    );
    const value = await settle(
      runPodScript(
        right.step,
        { act: DOC_ACT, sessionId: "sess-1" },
        { sourcePath: "src/Run.cs", sourceBundle: sealedBundle, podDirectory: "/pods/probe-pod" },
        "req-exec-2",
        "req-probe-2",
      ),
    );
    expect(value).toEqual({ status: "Succeeded", output: "ok" });
    expect(right.calls.map((c) => [c.key, c.requestId])).toEqual([
      ["revit.detail.elements", "req-probe-2"],
      ["scripting.execute", "req-exec-2"],
    ]);
    expect(right.calls[1]?.body).toMatchObject({
      sourcePath: "src/Run.cs",
      podDirectory: "/pods/probe-pod",
      sourceBundle: sealedBundle,
    });
  });

  test("requireScriptSuccess distinguishes Succeeded, Cancelled, and error diagnostics", () => {
    expect(() => requireScriptSuccess({ status: "Succeeded" })).not.toThrow();
    expect(() =>
      requireScriptSuccess({
        status: "Cancelled",
        diagnostics: [{ severity: "Error", message: "Stopped by caller\nstack line" }],
      }),
    ).toThrow(Refused);
    try {
      requireScriptSuccess({
        status: "RuntimeFailed",
        diagnostics: [{ severity: "Error", message: "Diameter changed\nat Heal.Execute()" }],
      });
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).problem).toBe("script.failed");
      expect((error as Refused).status).toBe(422);
      expect((error as Refused).message).toBe("Script execution RuntimeFailed: Diameter changed");
    }
  });

  test("Hydronic sizing Page runs Heal.cs once via pe.script, keeps script before/after rows, reads back independently, and refuses stale openings", async () => {
    const html = await readFile(
      join(repoRoot, "examples", "pods", "hydronic", "pages", "sizing", "index.html"),
      "utf8",
    );
    expect(html).not.toContain("pe.diff");
    expect(html).not.toContain("permissionMode");
    expect(html).toContain("pe.script('/pages/sizing/Heal.cs'");
    expect(html).toContain("pe.sameDocumentAct(current, reading.act)");
    expect(html).toContain("await read(reading.system)");

    // Execute the shipped Page's actual apply flow by importing its sibling size.mjs and running
    // the exact script block with a minimal real pe adapter.
    const modSource = /<script type="module">([\s\S]*?)<\/script>/.exec(html)?.[1];
    expect(modSource).toBeTruthy();
    const { fromRevit, size } = await import(
      new URL("../../../../examples/pods/hydronic/pages/sizing/size.mjs", import.meta.url).href
    );
    const body = modSource!.replace(/^\s*import[^\n]*\n/, "");

    const calls: { method: string; args: unknown[] }[] = [];
    let currentAct = { ...DOC_ACT };
    let pipeDiameterFt = 25 / 304.8;
    let renderedTree: unknown;

    const makeMembers = () => ({
      systemUniqueId: "sys-1",
      systems: [
        {
          uniqueId: "sys-1",
          name: "CHW-1",
          domain: "piping",
          source: {
            state: "Value",
            value: {
              baseConnectorId: 1,
              connectors: [{ connectorId: 1, peers: [{ uniqueId: "pipe-1" }] }],
            },
          },
        },
      ],
      elements: [
        {
          uniqueId: "pipe-1",
          elementId: 101,
          name: "Pipe",
          kind: "curve",
          flowCubicFeetPerSecond: { state: "Value", value: 1 / 28.316846592 },
          nominalDiameterFt: { state: "Value", value: pipeDiameterFt },
          lengthFt: { state: "Value", value: 10 / 0.3048 },
          segment: { state: "Value", value: { uniqueId: "seg-1" } },
          connectors: [{ peers: [] }],
        },
      ],
    });
    const segments = {
      segments: [
        {
          uniqueId: "seg-1",
          sizes: [
            { nominalDiameterFt: 25 / 304.8, innerDiameterFt: 25 / 304.8 },
            { nominalDiameterFt: 32 / 304.8, innerDiameterFt: 32 / 304.8 },
          ],
        },
      ],
    };

    const expand = (node: unknown): unknown => {
      if (!node || typeof node !== "object") return node;
      const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
      if (typeof el.type === "function")
        return expand((el.type as (p: unknown) => unknown)(el.props));
      return { ...el, children: (el.children ?? []).flat(Infinity).map(expand) };
    };
    const allNodes = (
      node: unknown,
    ): Array<{ type?: unknown; props?: Record<string, unknown> }> => {
      if (!node || typeof node !== "object") return [];
      const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
      return [el, ...(el.children ?? []).flat(Infinity).flatMap(allNodes)];
    };

    let kernelState: Record<string, unknown> = {};
    const pe = {
      uiReady: Promise.resolve(),
      ui: {
        h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
          type,
          props: props ?? {},
          children,
        }),
        createRoot: () => ({
          render: (tree: unknown) => {
            renderedTree = expand(tree);
          },
        }),
        Fragment: "fragment",
        Button: "Button",
        Input: "Input",
        Code: "Code",
        ArtifactFrame: "ArtifactFrame",
        HintHost: "HintHost",
      },
      target: async () => ({ title: "Hydronic", kind: "project" }),
      documentAct: async () => currentAct,
      sameDocumentAct: (a: DocumentActTarget | undefined, b: DocumentActTarget | undefined) =>
        !!a?.fence &&
        !!b?.fence &&
        a.key === b.key &&
        a.fence.openId === b.fence.openId &&
        a.fence.incarnationId === b.fence.incarnationId &&
        a.fence.keyEpoch === b.fence.keyEpoch,
      refuse: (msg: string) => calls.push({ method: "refuse", args: [msg] }),
      read: async (key: string, input: unknown, act: unknown) => {
        calls.push({ method: "read", args: [key, input, act] });
        if (key === "mep.system.members") return makeMembers();
        if (key === "mep.segment.sizes") return segments;
        throw Error(`Unexpected read ${key}`);
      },
      script: async (
        path: string,
        opts: {
          input?: { edits?: Array<{ uniqueId: string; expected: number; diameter: number }> };
          expectedDocument?: unknown;
        },
      ) => {
        calls.push({ method: "script", args: [path, opts] });
        pipeDiameterFt = opts.input!.edits![0]!.diameter / 304.8;
        return {
          rows: opts.input!.edits!.map((e) => ({
            elementId: 101,
            uniqueId: e.uniqueId,
            before: e.expected,
            after: e.diameter,
          })),
        };
      },
      state: async ({
        reduce,
        base,
        render,
      }: {
        reduce: (s: Record<string, unknown>, e: Record<string, unknown>) => Record<string, unknown>;
        base: Record<string, unknown>;
        render: (s: Record<string, unknown>) => void;
      }) => {
        kernelState = base;
        const k = {
          get state() {
            return kernelState;
          },
          fire: async (event: Record<string, unknown>) => {
            kernelState = reduce(kernelState, event);
            render(kernelState);
          },
        };
        render(kernelState);
        return k;
      },
    };
    const document = { getElementById: () => ({}) };

    const runPage = new Function(
      "fromRevit",
      "size",
      "pe",
      "document",
      `return (async () => {\n${body}\n})();`,
    );
    await runPage(fromRevit, size, pe, document);

    const findButton = (label: string) =>
      allNodes(renderedTree).find((n) => n.type === "Button" && n.props?.label === label);

    // 1. Read system, choose 32 mm, apply -> ONE Heal.cs script run + independent readback!
    await (findButton("Read system")!.props!.onPress as () => Promise<void>)();
    const select = allNodes(renderedTree).find(
      (n) => n.type === "select" && n.props?.["aria-label"] === "Diameter for Pipe 101",
    );
    await (select!.props!.onChange as (e: { target: { value: string } }) => Promise<void>)({
      target: { value: "32" },
    });
    const readsBeforeApply = calls.filter((c) => c.method === "read").length;
    await (findButton("Apply chosen diameters")!.props!.onPress as () => Promise<void>)();

    const scriptCalls = calls.filter((c) => c.method === "script");
    expect(scriptCalls).toHaveLength(1);
    expect(scriptCalls[0]!.args).toEqual([
      "/pages/sizing/Heal.cs",
      {
        input: { edits: [{ uniqueId: "pipe-1", expected: 25, diameter: 32 }] },
        expectedDocument: DOC_ACT,
      },
    ]);
    expect((kernelState.receipt as { rows: unknown[] }).rows).toEqual([
      { elementId: 101, uniqueId: "pipe-1", before: 25, after: 32 },
    ]);
    // Independent readback ran after Heal.cs and updated the reading to 32 mm.
    expect(calls.filter((c) => c.method === "read").length).toBeGreaterThan(readsBeforeApply);
    expect((kernelState.reading as { pipes: Array<{ diameter: number }> }).pipes[0]!.diameter).toBe(
      32,
    );

    // 2. Changed opening fence refuses BEFORE dispatching Heal.cs!
    const selectAfter = allNodes(renderedTree).find(
      (n) => n.type === "select" && n.props?.["aria-label"] === "Diameter for Pipe 101",
    );
    await (selectAfter!.props!.onChange as (e: { target: { value: string } }) => Promise<void>)({
      target: { value: "25" },
    });
    currentAct = { ...DOC_ACT, fence: { ...DOC_ACT.fence, openId: "open-2" } };
    await (findButton("Apply chosen diameters")!.props!.onPress as () => Promise<void>)();
    expect(calls.filter((c) => c.method === "script")).toHaveLength(1);
    const status = allNodes(renderedTree).find((n) => n.props?.role === "status");
    expect(String((status as { children?: unknown[] })?.children?.[0])).toContain(
      "The document changed",
    );
  });

  test("gatewayExecutor stamps suppressDialogs by caller kind and passes the same captured podDirectory", async () => {
    const { pods, state } = await makeTempHome("pe-opscript-gw-");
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
      const fleet = {
        roster: Effect.succeed({
          sessions: [
            {
              sessionId: "sess-1",
              process: { id: 4242, startUtcUnixMs: 1_700_000_000_000 },
              revitVersion: "2026",
            },
          ],
          documents: [
            {
              sessionId: "sess-1",
              act: DOC_ACT,
              title: "Hydronic",
              isFamilyDocument: false,
            },
          ],
          complete: true,
        }),
      } as unknown as RevitFleet["Service"];
      const executor = gatewayExecutor(
        "scripting.execute",
        fleet,
        () => Effect.void,
        undefined as never,
      );
      const runFor = async (identity: RequestIdentityValue) => {
        const { step, calls } = makeStepRunner(() => ({
          status: "Succeeded",
          output: "",
          diagnostics: [],
          revitVersion: "2026",
          targetFramework: "net8.0-windows",
          executionId: "exec-1",
        }));
        const stubReads = Layer.mergeAll(
          FeedDepsNoopLayer,
          Layer.succeed(RequestIdentity, identity),
          Layer.succeed(RevitRead, {} as RevitRead["Service"]),
          Layer.succeed(WorkRead, {} as WorkRead["Service"]),
          Layer.succeed(HomeRead, {} as HomeRead["Service"]),
        );
        const ctx: BindContext = {
          by: identity as Writer,
          requestId: "act-script-1",
          admissionId: "act-script-1",
          target: { kind: "document", ...DOC_ACT, session: "sess-1" },
          incarnation: "inc-1",
          readReceipts: () => Effect.succeed([]),
        };
        const bound = await settle(
          executor
            .bind({ workspaceKey: "hydronic", sourcePath: "pages/sizing/Heal.cs" }, ctx)
            .pipe(Effect.provide(stubReads)),
        );
        await settle(executor.run(bound.prepared, step));
        return calls[0]!.body as Record<string, unknown>;
      };

      const humanBody = await runFor({
        requestId: "req-human",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      });
      expect(humanBody.suppressDialogs).toBe(false);
      expect(humanBody.podDirectory).toBe(join(pods, "hydronic"));
      expect(humanBody).not.toHaveProperty("caller");
      expect(humanBody).not.toHaveProperty("holdOrigin");

      const peaBody = await runFor({
        requestId: "req-pea",
        caller: {
          kind: "pea",
          context: "ctx-1",
          thread: "thread-1",
          run: { thread: "thread-1", turn: "turn-1" },
        },
        readOnly: false,
      });
      expect(peaBody.suppressDialogs).toBe(true);
      expect(peaBody.podDirectory).toBe(join(pods, "hydronic"));
      expect(peaBody).not.toHaveProperty("caller");
      expect(peaBody).not.toHaveProperty("holdOrigin");
    } finally {
      await index.close();
    }
  });
});
