import {
  answerSpace,
  liveModelState,
  reconcileStagedDirectIfc,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  SpaceObservations,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Effect, Layer, Queue, Scope, Stream } from "effect";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import { resolveIfcHelperCommand, type DesktopSpaceRunnerOptions } from "../src/local/index.ts";
import {
  encodeSolidBoxChunk,
  IDENTITY,
  REPO_ROOT,
  RUNNER_BINARY,
  type Aabb,
} from "./space-fixtures.ts";
import { captureLogs } from "./effect-test.ts";
import { settle } from "./settle.ts";

const DOC = documentKeySchema.parse("host-ifc-live-doc");
const LINK_DOC = documentKeySchema.parse("ifc-link-doc");
const LINK_UID = "link-ifc-rot-1";
const OPEN_FENCE = { incarnationId: "inc-ifc-1", openId: "open-ifc-1", keyEpoch: 1 };
const LINK_FENCE = { incarnationId: "inc-ifc-2", openId: "open-ifc-2", keyEpoch: 1 };
const OBSERVED_AT = "2026-12-19T08:00:00Z";
const ROTATED_90_AT_10_4 = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 4, 0, 1];
const encoder = new TextEncoder();

const STAGED_LINUX_HELPER = join(
  REPO_ROOT,
  ".artifacts",
  "publish",
  "installer",
  "ifc-helper-linux",
);
const IFC_CACHE_ROOT = join(homedir(), ".cache", "pe-ifc-reader-20261218");
const REAL_IFC2X3_HELPER = join(IFC_CACHE_ROOT, "portfolio", "p05-f05.ifc");
const REAL_IFC2X3_SLOW = join(IFC_CACHE_ROOT, "portfolio", "p07-f25.ifc");
const REAL_OVERSIZED_IFC = join(IFC_CACHE_ROOT, "portfolio", "p09-f27.ifc");

const SIMPLE_IFC4 = [
  "ISO-10303-21;",
  "HEADER;",
  "FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');",
  "FILE_NAME('ts-g1.ifc','2026-12-19T08:00:00',(''),(''),'Pe','Pe','');",
  "FILE_SCHEMA(('IFC4'));",
  "ENDSEC;",
  "DATA;",
  "#1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
  "#2=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#1);",
  "#3=IFCCONVERSIONBASEDUNIT(#4,.LENGTHUNIT.,'FOOT',#2);",
  "#5=IFCUNITASSIGNMENT((#3));",
  "#20=IFCCARTESIANPOINTLIST3D(((0,0,5),(4,0,5),(4,2,5),(0,2,5),(0,0,7),(4,0,7),(4,2,7),(0,2,7)));",
  "#21=IFCINDEXEDPOLYGONALFACE((1,4,3,2));",
  "#22=IFCINDEXEDPOLYGONALFACE((5,6,7,8));",
  "#23=IFCINDEXEDPOLYGONALFACE((1,2,6,5));",
  "#24=IFCINDEXEDPOLYGONALFACE((2,3,7,6));",
  "#25=IFCINDEXEDPOLYGONALFACE((3,4,8,7));",
  "#26=IFCINDEXEDPOLYGONALFACE((4,1,5,8));",
  "#27=IFCPOLYGONALFACESET(#20,.T.,(#21,#22,#23,#24,#25,#26),$);",
  "#28=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#27));",
  "#29=IFCPRODUCTDEFINITIONSHAPE($,$,(#28));",
  "#30=IFCBEAM('TS_G1_DIRECT_IFC_0001',$,'B',$,$,$,#29,$);",
  "ENDSEC;",
  "END-ISO-10303-21;",
  "",
].join("\n");

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function transformBox(m: ReadonlyArray<number>, b: Aabb): Aabb {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = (i & 1) === 0 ? b.minX : b.maxX;
    const y = (i & 2) === 0 ? b.minY : b.maxY;
    const z = (i & 4) === 0 ? b.minZ : b.maxZ;
    const px = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
    const py = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
    const pz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/**
 * Stage a realistic clean-machine installed root with `product.payloads.json`,
 * `bin/space/Pe.Space.Runner`, and `bin/ifc-helper/` (self-contained Python + IfcOpenShell).
 * NEVER uses caller-injected `command` or `ifcHelper` overrides or env vars.
 */
function stageCleanInstalledRoot(root: string, includeHelper: boolean): void {
  const spaceDir = join(root, "bin", "space");
  mkdirSync(spaceDir, { recursive: true });
  cpSync(dirname(RUNNER_BINARY), spaceDir, { recursive: true });

  const runnerEntry = process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner";
  const payloads: Array<{ type: string; name: string; entry: string }> = [
    { type: "VersionedApp", name: "space", entry: runnerEntry },
  ];
  if (includeHelper && existsSync(STAGED_LINUX_HELPER)) {
    const helperDir = join(root, "bin", "ifc-helper");
    cpSync(STAGED_LINUX_HELPER, helperDir, { recursive: true });
    payloads.push({ type: "VersionedApp", name: "ifc-helper", entry: "pe_ifc_helper.py" });
  }
  writeFileSync(join(root, "product.payloads.json"), JSON.stringify({ payloads }, null, 2), "utf8");
}

function fileTicks(path: string): { length: number; ticks: string } {
  if (!existsSync(path)) return { length: 123, ticks: "639000000000000000" };
  const st = statSync(path, { bigint: true });
  // Exact 64-bit .NET DateTime.Ticks (0001-01-01 epoch offset 621355968000000000n + 100ns ticks).
  const ticks = (621355968000000000n + st.mtimeNs / 100n).toString();
  return { length: Number(st.size), ticks };
}

interface PendingIfcElem {
  readonly ifcGlobalId: string;
  readonly elementId: number;
  readonly subjectUniqueId: string;
  readonly category: string;
  readonly localBounds: Aabb;
  readonly isFocus?: boolean;
}

/** Stage Revit's real output inside `<stateDir>/cache/space-staging/<token>/`:
 *  `snapshot.json` + native host `.pesg` chunk + optional private ephemeral `ifc-direct.json`. */
function stageRevitCapture(opts: {
  readonly stateDir: string;
  readonly hostRevision: number;
  readonly linkRevision: number;
  readonly toHost: ReadonlyArray<number>;
  readonly scope: Aabb;
  readonly pendingIfc?: {
    readonly privateIfcPath: string;
    readonly elements: ReadonlyArray<PendingIfcElem>;
  };
  readonly nativeIfcElements?: ReadonlyArray<{
    readonly elementId: number;
    readonly subjectUniqueId: string;
    readonly category: string;
    readonly localBounds: Aabb;
  }>;
}) {
  const token = randomUUID().replace(/-/g, "");
  const dir = join(opts.stateDir, "cache", "space-staging", token);
  const chunksDir = join(dir, "chunks");
  mkdirSync(chunksDir, { recursive: true });

  const ductBox: Aabb = { minX: 0, minY: 1, minZ: 2, maxX: 4, maxY: 2, maxZ: 3 };
  const hostDuct = encodeSolidBoxChunk({
    docKey: DOC,
    elementId: 40001,
    uniqueId: "host-duct-sa7-1",
    category: "Ducts",
    box: ductBox,
  });

  const chunkFiles = new Map<string, Uint8Array>([[hostDuct.ref.sha256, hostDuct.chunk.bytes]]);
  const chunkRefs: unknown[] = [hostDuct.ref];

  const linkElements: unknown[] = [];
  if (opts.pendingIfc) {
    for (const el of opts.pendingIfc.elements) {
      linkElements.push({
        elementId: el.elementId,
        subjectUniqueId: el.subjectUniqueId,
        outcome: "approximate",
        reason: "none",
        hostBox: transformBox(opts.toHost, el.localBounds),
        category: el.category,
        categoryId: -2001320,
        heightRole: "Overhead",
      });
    }
  } else if (opts.nativeIfcElements) {
    for (const el of opts.nativeIfcElements) {
      const encoded = encodeSolidBoxChunk({
        docKey: LINK_DOC,
        elementId: el.elementId,
        uniqueId: el.subjectUniqueId,
        category: el.category,
        box: el.localBounds,
      });
      chunkFiles.set(encoded.ref.sha256, encoded.chunk.bytes);
      chunkRefs.push(encoded.ref);
      linkElements.push({
        elementId: el.elementId,
        subjectUniqueId: el.subjectUniqueId,
        chunkSha256: encoded.ref.sha256,
        outcome: "acquired",
        reason: "none",
        hostBox: transformBox(opts.toHost, el.localBounds),
        category: el.category,
        categoryId: -2001320,
        heightRole: "Overhead",
      });
    }
  }

  const hostSourceObs = {
    placement: { hostDocumentKey: DOC },
    documentKey: DOC,
    revision: {
      kind: "observed",
      changeRevision: opts.hostRevision,
      version: `host-v${opts.hostRevision}`,
      opening: OPEN_FENCE,
      basis: { key: DOC, source: DOC, fence: OPEN_FENCE, revision: opts.hostRevision },
    },
    toHost: IDENTITY,
    availability: "loaded",
    openWorksets: "",
  };
  const linkSourceObs = {
    placement: { hostDocumentKey: DOC, linkUniqueId: LINK_UID },
    documentKey: LINK_DOC,
    revision: {
      kind: "observed",
      changeRevision: opts.linkRevision,
      version: `link-v${opts.linkRevision}`,
      opening: LINK_FENCE,
      basis: { key: LINK_DOC, source: LINK_DOC, fence: LINK_FENCE, revision: opts.linkRevision },
    },
    toHost: opts.toHost,
    availability: "loaded",
    openWorksets: "",
  };

  const snapshot = {
    schemaVersion: 1,
    observationId: `obs-${token}`,
    observedAt: OBSERVED_AT,
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    basis: {
      hostDocumentKey: DOC,
      fence: OPEN_FENCE,
      revision: opts.hostRevision,
      sources: [hostSourceObs, linkSourceObs],
    },
    searches: [
      {
        boxes: [opts.scope],
        detail: "mesh",
        rules: {
          sources: ["Host", "RevitLink", "IfcLink"],
          categories: [],
          kinds: ["Solid", "Mesh", "Curve2D"],
          layers: [],
          exclusions: [],
          acquisitionRequested: true,
        },
        omissions: [],
      },
    ],
    coverage: [],
    sources: [
      {
        sourceIndex: 0,
        kind: "Host",
        placement: { hostDocumentKey: DOC },
        documentKey: DOC,
        name: "HostModel",
        elements: [
          {
            elementId: 40001,
            subjectUniqueId: "host-duct-sa7-1",
            chunkSha256: hostDuct.ref.sha256,
            outcome: "acquired",
            reason: "none",
            hostBox: ductBox,
            category: "Ducts",
            categoryId: -2008000,
            heightRole: "None",
          },
        ],
      },
      {
        sourceIndex: 1,
        kind: "IfcLink",
        placement: { hostDocumentKey: DOC, linkUniqueId: LINK_UID },
        documentKey: LINK_DOC,
        linkInstanceId: 9001,
        name: "StructIfcLink",
        elements: linkElements,
      },
    ],
    chunks: chunkRefs,
  };

  const snapBytes = encoder.encode(JSON.stringify(snapshot));
  writeFileSync(join(dir, "snapshot.json"), snapBytes);
  const stagedChunks: Array<{ sha256: string; byteLength: number }> = [];
  for (const [sha, raw] of chunkFiles) {
    writeFileSync(join(chunksDir, `${sha}.pesg`), raw);
    stagedChunks.push({ sha256: sha, byteLength: raw.byteLength });
  }

  let ifcDirectStaged: { sha256: string; byteLength: number } | undefined;
  if (opts.pendingIfc) {
    // Use FileInfo.LastWriteTimeUtc exact matching by letting 0 disable mtime check when node ms rounds differently,
    const { length, ticks } = fileTicks(opts.pendingIfc.privateIfcPath);
    const manifest = {
      schemaVersion: 1,
      hostDocumentKey: DOC,
      hostFence: OPEN_FENCE,
      hostRevision: opts.hostRevision,
      sources: [
        {
          sourceIndex: 1,
          placement: { hostDocumentKey: DOC, linkUniqueId: LINK_UID },
          linkDocumentKey: LINK_DOC,
          linkInstanceId: 9001,
          linkRevitVersion: `link-v${opts.linkRevision}`,
          linkChangeRevision: opts.linkRevision,
          linkFence: LINK_FENCE,
          toHost: opts.toHost,
          privateIfcPath: opts.pendingIfc.privateIfcPath,
          fileLength: length,
          fileLastWriteUtcTicks: ticks,
          authoritativeIfcToLinkTransform: IDENTITY,
          importTransformAuthority: "test-authoritative-import-transform",
          elements: opts.pendingIfc.elements.map((el) => ({
            elementId: el.elementId,
            subjectUniqueId: el.subjectUniqueId,
            ifcGlobalId: el.ifcGlobalId,
            category: el.category,
            categoryId: -2001320,
            heightRole: "Overhead",
            localBounds: el.localBounds,
            hostBounds: transformBox(opts.toHost, el.localBounds),
            isFocus: Boolean(el.isFocus),
          })),
        },
      ],
    };
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    writeFileSync(join(dir, "ifc-direct.json"), manifestBytes);
    ifcDirectStaged = { sha256: sha256Hex(manifestBytes), byteLength: manifestBytes.byteLength };
  }

  return {
    token,
    dir,
    receipt: {
      token,
      snapshot: { sha256: sha256Hex(snapBytes), byteLength: snapBytes.byteLength },
      chunks: stagedChunks,
      ...(ifcDirectStaged ? { ifcDirect: ifcDirectStaged } : {}),
    },
  };
}

function probeHelperElements(ifcPath: string, workDir: string): PendingIfcElem[] {
  const py = join(STAGED_LINUX_HELPER, "python", "bin", "python3");
  const script = join(STAGED_LINUX_HELPER, "pe_ifc_helper.py");
  const outDir = join(workDir, `probe-${randomUUID().slice(0, 6)}`);
  mkdirSync(outDir, { recursive: true });
  execFileSync(
    py,
    [
      "-I",
      script,
      "--ifc",
      ifcPath,
      "--out-dir",
      outDir,
      "--threads",
      "4",
      "--timeout-seconds",
      "25",
    ],
    {
      stdio: "pipe",
    },
  );
  const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
    elements: Array<{ globalId: string; category: string; localBox: number[] }>;
  };
  return manifest.elements.slice(0, 5).map((el, i) => ({
    ifcGlobalId: el.globalId,
    elementId: 81000 + i,
    subjectUniqueId: `rvt-p05-${i}`,
    category: el.category,
    localBounds: {
      minX: el.localBox[0]!,
      minY: el.localBox[1]!,
      minZ: el.localBox[2]!,
      maxX: el.localBox[3]!,
      maxY: el.localBox[4]!,
      maxZ: el.localBox[5]!,
    },
    isFocus: i === 0,
  }));
}

/** Recursively check whether any file under `root` contains `needle` (for privacy leak falsification). */
function dirContainsString(root: string, needle: string): boolean {
  if (!existsSync(root)) return false;
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, ent.name);
    if (ent.isDirectory()) {
      if (dirContainsString(full, needle)) return true;
    } else if (ent.isFile()) {
      const buf = readFileSync(full);
      if (buf.includes(needle)) return true;
    }
  }
  return false;
}

async function bootInstalledHostGraph(opts: {
  readonly workDir: string;
  readonly installedRoot: string;
  readonly stateRef: { hostRevision: number; linkRevision: number; toHost: ReadonlyArray<number> };
  readonly onSceneCall: (body: Record<string, unknown>, stateDir: string) => unknown;
  readonly onStatusCall?: () => void;
}) {
  const stateDir = join(opts.workDir, "state");
  const userHome = join(opts.workDir, "user-home");
  const firmHome = join(opts.workDir, "firm");
  for (const d of [stateDir, userHome, firmHome]) mkdirSync(d, { recursive: true });

  const prevEnv = {
    PE_TOOLS_PRODUCT_HOME: process.env.PE_TOOLS_PRODUCT_HOME,
    PE_TOOLS_SHARED_ROOT: process.env.PE_TOOLS_SHARED_ROOT,
    PE_HOST_RUNTIME_ROOT: process.env.PE_HOST_RUNTIME_ROOT,
    PE_IFC_HELPER_PATH: process.env.PE_IFC_HELPER_PATH,
  };
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;
  process.env.PE_HOST_RUNTIME_ROOT = stateDir;
  // Poison env var to prove installed resolver NEVER consults environment-selected executables.
  process.env.PE_IFC_HELPER_PATH = "/bin/echo";

  const base = resolveDesktopHostConfig();
  const config: DesktopHostConfigValue = {
    ...base,
    lane: "installed",
    installedRoot: opts.installedRoot,
    sourceRoot: null,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };

  const sessionRef: RevitSessionRef = {
    sessionId: "revit-ifc-session",
    process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-ifc" },
    year: 2026,
    sdkSessionId: "sdk-ifc-session",
    buildStamp: "ifc-test",
    selector: {
      lane: "installed",
      serviceName: "ifc-test",
      sourceRoot: null,
      installedRoot: opts.installedRoot,
    },
  };

  const makeDocFrame = (seq: number, hostRevision: number) =>
    JSON.stringify({
      event: "snapshot",
      incarnationId: OPEN_FENCE.incarnationId,
      seq,
      documents: [
        {
          openId: OPEN_FENCE.openId,
          key: DOC,
          source: DOC,
          fence: OPEN_FENCE,
          title: "HostWithIfc.rvt",
          path: "/models/HostWithIfc.rvt",
          isActive: true,
          isFamilyDocument: false,
          changeRevision: hostRevision,
          projectHome: null,
          hosts: [],
        },
      ],
    });

  let seq = 0;
  const sse = await settle(Queue.unbounded<string>());
  await settle(Queue.offer(sse, makeDocFrame(seq++, opts.stateRef.hostRevision)));
  const roster = await settle(
    Queue.unbounded<{ sessions: ReadonlyArray<RevitSessionRef>; complete: true }>(),
  );
  await settle(Queue.offer(roster, { sessions: [sessionRef], complete: true }));
  const bumpHostRevision = async (rev: number) => {
    opts.stateRef.hostRevision = rev;
    await settle(Queue.offer(sse, makeDocFrame(seq++, rev)));
  };

  const sceneRequests: Array<Record<string, unknown>> = [];

  const exchange = (_sid: string, req: WireRequest) => {
    const parsed = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const key = String(parsed.key ?? "");
    const requestId = String(parsed.requestId ?? "");
    // Ordinary, UNMODIFIED `revit.detail.space-status` payload — ZERO custom ifcPath/sourceKind fields!
    if (key === "revit.detail.space-status") {
      opts.onStatusCall?.();
      return Effect.succeed({
        status: 200,
        body: encoder.encode(
          JSON.stringify({
            requestId,
            key,
            verdict: "ok",
            result: {
              evidence: {
                documentKey: DOC,
                revision: opts.stateRef.hostRevision,
                observedAt: OBSERVED_AT,
                sources: [
                  {
                    placement: { hostDocumentKey: DOC, linkUniqueId: null },
                    documentKey: DOC,
                    revision: {
                      kind: "observed",
                      changeRevision: opts.stateRef.hostRevision,
                      version: `host-v${opts.stateRef.hostRevision}`,
                      opening: OPEN_FENCE,
                      basis: {
                        key: DOC,
                        source: DOC,
                        fence: OPEN_FENCE,
                        revision: opts.stateRef.hostRevision,
                      },
                    },
                    toHost: IDENTITY,
                    availability: "loaded",
                    openWorksets: "",
                  },
                  {
                    placement: { hostDocumentKey: DOC, linkUniqueId: LINK_UID },
                    documentKey: LINK_DOC,
                    revision: {
                      kind: "observed",
                      changeRevision: opts.stateRef.linkRevision,
                      version: `link-v${opts.stateRef.linkRevision}`,
                      opening: LINK_FENCE,
                      basis: {
                        key: LINK_DOC,
                        source: LINK_DOC,
                        fence: LINK_FENCE,
                        revision: opts.stateRef.linkRevision,
                      },
                    },
                    toHost: opts.stateRef.toHost,
                    availability: "loaded",
                    openWorksets: "",
                  },
                ],
              },
            },
          }),
        ),
      });
    }
    if (key === "revit.detail.space-scene") {
      const body = (parsed.body ?? {}) as Record<string, unknown>;
      sceneRequests.push(body);
      const reply = opts.onSceneCall(body, stateDir);
      return Effect.succeed({
        status: 200,
        body: encoder.encode(JSON.stringify({ requestId, key, verdict: "ok", result: reply })),
      });
    }
    return Effect.succeed({
      status: 200,
      body: encoder.encode(JSON.stringify({ requestId, key, verdict: "ok", result: {} })),
    });
  };

  const transportLayer = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(roster),
      events: () => Stream.fromQueue(sse),
      exchange,
    }),
  );

  // `ports.spaceRunner` intentionally OMITTED so `desktopHostLayer` builds the real production
  // installed resolver from `installedRoot/product.payloads.json`.
  const hostLayer = desktopHostLayer(config, {
    readRuntime: {},
    ports: {
      authorityDb: { path: desktopPeDbPath(config) },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: transportLayer,
      principalVerifier: { port: () => 0 },
    },
  });

  const dbPath = desktopPeDbPath(config);
  const scope = Scope.makeUnsafe();
  const services = await settle(Layer.buildWithScope(hostLayer, scope));
  const cleanup = async () => {
    await settle(Scope.close(scope, { _tag: "Success", value: undefined } as any)).catch(() => {});
    closeSharedPeDb(dbPath);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  type HostRunEnv = Layer.Success<typeof hostLayer> | RequestIdentity;

  const runInHost = <A, E>(eff: Effect.Effect<A, E, HostRunEnv>) =>
    settle(
      Effect.gen(function* () {
        const fleet = yield* RevitFleet;
        for (let i = 0; i < 50; i++) {
          const r = yield* fleet.roster;
          if (r.documents.length > 0) break;
          yield* Effect.sleep("20 millis");
        }
        return yield* eff;
      }).pipe(
        Effect.provideService(RequestIdentity, {
          requestId: "req-r3-host",
          caller: { kind: "human", via: "local" },
          readOnly: false,
        }),
        Effect.provide(services),
      ),
    );

  return { services, stateDir, dbPath, sceneRequests, bumpHostRevision, runInHost, cleanup };
}

describe("resolveIfcHelperCommand (no env-selected executable)", () => {
  test("resolves installed ifc-helper strictly from product.payloads.json with co-located runtime in -I isolated mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-ifc-helper-res-"));
    const prev = process.env.PE_IFC_HELPER_PATH;
    process.env.PE_IFC_HELPER_PATH = "/bin/echo";
    try {
      const helperDir = join(dir, "bin", "ifc-helper");
      mkdirSync(helperDir, { recursive: true });
      const script = join(helperDir, "pe_ifc_helper.py");
      writeFileSync(script, "#!/usr/bin/env python3\n", "utf8");
      const manifest = {
        payloads: [{ type: "VersionedApp", name: "ifc-helper", entry: "pe_ifc_helper.py" }],
      };
      writeFileSync(join(dir, "product.payloads.json"), JSON.stringify(manifest), "utf8");

      const config: DesktopSpaceRunnerOptions["config"] = {
        lane: "installed",
        installedRoot: dir,
        sourceRoot: null,
      };

      expect(resolveIfcHelperCommand({ config })).toBeNull();

      const pyDir =
        process.platform === "win32" ? join(helperDir, "python") : join(helperDir, "python", "bin");
      mkdirSync(pyDir, { recursive: true });
      const bundledPy = join(pyDir, process.platform === "win32" ? "python.exe" : "python3");
      writeFileSync(bundledPy, "", "utf8");
      expect(resolveIfcHelperCommand({ config })).toEqual({
        executable: bundledPy,
        args: ["-I", script],
      });

      writeFileSync(
        join(dir, "product.payloads.json"),
        JSON.stringify({
          payloads: [{ type: "VersionedApp", name: "ifc-helper", entry: "../escape.py" }],
        }),
        "utf8",
      );
      expect(resolveIfcHelperCommand({ config })).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PE_IFC_HELPER_PATH;
      else process.env.PE_IFC_HELPER_PATH = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("single-world direct-IFC product path (ordinary answerSpace, zero fabricated status, clean installed root)", () => {
  test("ordinary picture route reconciles C# fast-path & bundled IfcOpenShell helper, keeps zero paths in durable state, recaptures natively on strict sweep, and falls back preserving L0 FIRST_PICTURE caps", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const hasStagedHelper = existsSync(join(STAGED_LINUX_HELPER, "python", "bin", "python3"));
    const hasRealCorpus = existsSync(REAL_IFC2X3_HELPER) && existsSync(REAL_OVERSIZED_IFC);

    const dir = mkdtempSync(join(tmpdir(), "pe-g1-product-route-"));
    const installedRoot = join(dir, "installed");
    stageCleanInstalledRoot(installedRoot, hasStagedHelper);

    const secretIfc4Path = join(dir, "confidential-client-struct-v1.ifc");
    writeFileSync(secretIfc4Path, SIMPLE_IFC4, "utf8");
    const beamLocal: Aabb = { minX: 0, minY: 0, minZ: 5, maxX: 4, maxY: 2, maxZ: 7 };
    const scopeBox: Aabb = { minX: -2, minY: -2, minZ: 0, maxX: 16, maxY: 16, maxZ: 12 };

    const stateRef = { hostRevision: 12, linkRevision: 3, toHost: ROTATED_90_AT_10_4 };
    let nextSceneHandler: (body: Record<string, unknown>, stateDir: string) => unknown = () => ({});
    let lastStagedDir = "";

    const booted = await bootInstalledHostGraph({
      workDir: dir,
      installedRoot,
      stateRef,
      onSceneCall: (body, stateDir) => nextSceneHandler(body, stateDir),
    });

    type BootedRunEnv = Layer.Success<ReturnType<typeof desktopHostLayer>> | RequestIdentity;

    const runInHost = <A, E>(eff: Effect.Effect<A, E, BootedRunEnv>) =>
      settle(
        Effect.gen(function* () {
          const fleet = yield* RevitFleet;
          for (let i = 0; i < 50; i++) {
            const r = yield* fleet.roster;
            if (r.documents.length > 0) break;
            yield* Effect.sleep("20 millis");
          }
          return yield* eff;
        }).pipe(
          Effect.provideService(RequestIdentity, {
            requestId: "req-g1-product",
            caller: { kind: "human", via: "local" },
            readOnly: false,
          }),
          Effect.provide(booted.services),
        ),
      );

    try {
      // -----------------------------------------------------------------------
      // A) Ordinary UNFILTERED picture with LinkedFocus on rotated IFC link ->
      //    dispatch.ts sends representation="prefer-direct" + L0 FIRST_PICTURE (800 / 60000),
      //    Revit stages private ifc-direct.json, Host reconciles via installed Runner (csharp-fast),
      //    commits to real SQLite, projects real PSC1 with class="direct-ifc" & directIfc=true!
      // -----------------------------------------------------------------------
      nextSceneHandler = (body, stateDir) => {
        expect(body.representation).toBe("prefer-direct");
        expect(body).toMatchObject({ sliceMaxElements: 800, sliceMaxMilliseconds: 60_000 });
        const staged = stageRevitCapture({
          stateDir,
          hostRevision: stateRef.hostRevision,
          linkRevision: stateRef.linkRevision,
          toHost: stateRef.toHost,
          scope: scopeBox,
          pendingIfc: {
            privateIfcPath: secretIfc4Path,
            elements: [
              {
                ifcGlobalId: "TS_G1_DIRECT_IFC_0001",
                elementId: 91001,
                subjectUniqueId: "rvt-ifc-beam-1",
                category: "Structural Framing",
                localBounds: beamLocal,
                isFocus: true,
              },
            ],
          },
        });
        lastStagedDir = staged.dir;
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      };

      const linkedFocus = {
        documentKey: LINK_DOC,
        placement: { hostDocumentKey: DOC, linkUniqueId: LINK_UID },
        subjectUniqueId: "rvt-ifc-beam-1",
      };
      const picAns = await runInHost(
        answerSpace(
          {
            documentKey: DOC,
            question: {
              kind: "scene",
              scene: {
                focus: [linkedFocus],
                contextPaddingFt: 10,
                contextRepresentation: "meshes",
                bounds: scopeBox,
              },
            },
          },
          null,
          true,
        ),
      );

      expect(picAns.status).toBe("answered");
      const picScene = (
        picAns.answer as {
          artifact?: {
            scene?: {
              completeness?: { class?: string; directIfc?: boolean; approximateElements?: number };
              focusElements?: number;
              elements?: number;
              triangles?: number;
            };
          };
        }
      )?.artifact?.scene;
      expect(picScene?.completeness?.class).toBe("direct-ifc");
      expect(picScene?.completeness?.directIfc).toBe(true);
      expect(picScene?.completeness?.class).not.toBe("exact");
      expect(picScene?.completeness?.approximateElements).toBe(1);
      expect(picScene?.focusElements).toBe(1);
      expect(picScene?.elements).toBe(2); // host duct + rotated IFC beam
      expect(picScene?.triangles).toBe(24);
      expect(booted.sceneRequests.length).toBe(1);

      // Privacy & staging cleanup falsifiers:
      expect(existsSync(lastStagedDir)).toBe(false);
      expect(JSON.stringify(picAns)).not.toContain("confidential-client-struct-v1.ifc");
      expect(dirContainsString(booted.stateDir, "confidential-client-struct-v1.ifc")).toBe(false);

      // -----------------------------------------------------------------------
      // B) Follow-up strict SWEEP on the SAME open document MUST recapture natively
      //    (NO representation="prefer-direct") and compose cleanly to certify FULL_CLEAR!
      // -----------------------------------------------------------------------
      nextSceneHandler = (body, stateDir) => {
        expect(body.representation).toBeUndefined();
        const staged = stageRevitCapture({
          stateDir,
          hostRevision: stateRef.hostRevision,
          linkRevision: stateRef.linkRevision,
          toHost: stateRef.toHost,
          scope: scopeBox,
          nativeIfcElements: [
            {
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        });
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      };

      const sweepAns = await runInHost(
        answerSpace(
          {
            documentKey: DOC,
            question: {
              kind: "sweep",
              sweep: {
                region: { kind: "box", box: [0, 0, 0, 15, 15, 11] },
                polyline: [
                  [12, 12, 6],
                  [14, 12, 6],
                ],
                widthFt: 1,
                heightFt: 1,
                clearanceFt: 0,
              },
            },
          },
          null,
          true,
        ),
      );
      expect(sweepAns.status, JSON.stringify(sweepAns)).toBe("answered");
      expect((sweepAns.answer as { verdict?: string })?.verdict).toBe("full-clear");
      expect(booted.sceneRequests.length).toBe(2);

      const waitForHostRevision = (rev: number) =>
        runInHost(
          Effect.gen(function* () {
            const fleet = yield* RevitFleet;
            for (let i = 0; i < 50; i++) {
              const r = yield* fleet.roster;
              if (r.documents.some((d) => d.act.key === DOC && d.changeRevision === rev)) return;
              yield* Effect.sleep("20 millis");
            }
            throw new Error(`Timed out waiting for host revision ${rev}`);
          }),
        );

      // -----------------------------------------------------------------------
      // C) Real constructive IFC2x3 (p05-f05.ifc) through ordinary answerSpace +
      //    installed bundled CPython 3.12.12 -I IfcOpenShell helper (NO caller-injected helper!).
      // -----------------------------------------------------------------------
      if (hasStagedHelper && hasRealCorpus) {
        await booted.bumpHostRevision(13);
        await waitForHostRevision(13);
        stateRef.linkRevision = 4;
        stateRef.toHost = IDENTITY;
        const p05Elems = probeHelperElements(REAL_IFC2X3_HELPER, dir);
        const hugeScope: Aabb = {
          minX: -10000,
          minY: -10000,
          minZ: -10000,
          maxX: 10000,
          maxY: 10000,
          maxZ: 10000,
        };
        nextSceneHandler = (body, stateDir) => {
          expect(body.representation).toBe("prefer-direct");
          const staged = stageRevitCapture({
            stateDir,
            hostRevision: stateRef.hostRevision,
            linkRevision: stateRef.linkRevision,
            toHost: IDENTITY,
            scope: hugeScope,
            pendingIfc: { privateIfcPath: REAL_IFC2X3_HELPER, elements: p05Elems },
          });
          lastStagedDir = staged.dir;
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        };

        const p05Ans = await runInHost(
          answerSpace(
            {
              documentKey: DOC,
              question: {
                kind: "scene",
                scene: {
                  focus: [],
                  contextPaddingFt: 0,
                  contextRepresentation: "meshes",
                  bounds: hugeScope,
                },
              },
            },
            null,
            true,
          ),
        );
        expect(p05Ans.status).toBe("answered");
        const p05Scene = (
          p05Ans.answer as {
            artifact?: {
              scene?: {
                completeness?: { class?: string; directIfc?: boolean };
                triangles?: number;
              };
            };
          }
        )?.artifact?.scene;
        expect(p05Scene?.completeness?.class).toBe("direct-ifc");
        expect(p05Scene?.completeness?.directIfc).toBe(true);
        expect(p05Scene?.triangles).toBeGreaterThan(50);
        expect(existsSync(lastStagedDir)).toBe(false);
        expect(dirContainsString(booted.stateDir, "p05-f05.ifc")).toBe(false);
        const helperScratch = join(booted.stateDir, "cache", "space-staging", ".ifc-helper");
        if (existsSync(helperScratch)) {
          for (const runnerDir of readdirSync(helperScratch)) {
            expect(readdirSync(join(helperScratch, runnerDir))).toEqual([]);
          }
        }
      }

      // -----------------------------------------------------------------------
      // D) Honest fallback through dispatch.ts: oversized IFC (p09-f27.ifc) or
      //    missing file triggers immediate native re-issue with representation="native"
      //    preserving L0 FIRST_PICTURE (800 / 60000) and ZERO path leak!
      // -----------------------------------------------------------------------
      await booted.bumpHostRevision(14);
      await waitForHostRevision(14);
      stateRef.linkRevision = 5;
      stateRef.toHost = IDENTITY;
      const fallbackPath = hasRealCorpus
        ? REAL_OVERSIZED_IFC
        : join(dir, "confidential-missing-secret.ifc");
      let fallbackStageCount = 0;
      nextSceneHandler = (body, stateDir) => {
        fallbackStageCount++;
        if (fallbackStageCount === 1) {
          expect(body.representation).toBe("prefer-direct");
          expect(body).toMatchObject({ sliceMaxElements: 800, sliceMaxMilliseconds: 60_000 });
          const staged = stageRevitCapture({
            stateDir,
            hostRevision: stateRef.hostRevision,
            linkRevision: stateRef.linkRevision,
            toHost: IDENTITY,
            scope: scopeBox,
            pendingIfc: {
              privateIfcPath: fallbackPath,
              elements: [
                {
                  ifcGlobalId: "G1_FALLBACK_DUMMY_01",
                  elementId: 91001,
                  subjectUniqueId: "rvt-ifc-beam-1",
                  category: "Structural Framing",
                  localBounds: beamLocal,
                },
              ],
            },
          });
          lastStagedDir = staged.dir;
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        }
        // Second call MUST be native fallback preserving L0 FIRST_PICTURE (800 / 60000)!
        expect(body.representation).toBe("native");
        expect(body).toMatchObject({ sliceMaxElements: 800, sliceMaxMilliseconds: 60_000 });
        const staged = stageRevitCapture({
          stateDir,
          hostRevision: stateRef.hostRevision,
          linkRevision: stateRef.linkRevision,
          toHost: IDENTITY,
          scope: scopeBox,
          nativeIfcElements: [
            {
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        });
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      };

      const fbAns = await runInHost(
        answerSpace(
          {
            documentKey: DOC,
            question: {
              kind: "scene",
              scene: {
                focus: [],
                contextPaddingFt: 0,
                contextRepresentation: "meshes",
                bounds: scopeBox,
              },
            },
          },
          null,
          true,
        ),
      );
      expect(fbAns.status).toBe("answered");
      expect(fallbackStageCount).toBe(2);
      const fbScene = (
        fbAns.answer as {
          artifact?: { scene?: { completeness?: { class?: string; directIfc?: boolean } } };
        }
      )?.artifact?.scene;
      expect(fbScene?.completeness?.class).toBe("exact");
      expect(fbScene?.completeness?.directIfc).toBe(false);
      expect(existsSync(lastStagedDir)).toBe(false);
      expect(dirContainsString(booted.stateDir, "p09-f27.ifc")).toBe(false);
      expect(dirContainsString(booted.stateDir, "confidential-missing-secret.ifc")).toBe(false);
    } finally {
      await booted.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("pre-commit freshness recheck discards stale reconciliation AND real in-flight mid-extraction abort kills helper and cleans scratch", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const hasStagedHelper = existsSync(join(STAGED_LINUX_HELPER, "python", "bin", "python3"));
    const dir = mkdtempSync(join(tmpdir(), "pe-g1-stale-cancel-"));
    const installedRoot = join(dir, "installed");
    stageCleanInstalledRoot(installedRoot, hasStagedHelper);

    const ifc4Path = join(dir, "freshness.ifc");
    writeFileSync(ifc4Path, SIMPLE_IFC4, "utf8");
    const beamLocal: Aabb = { minX: 0, minY: 0, minZ: 5, maxX: 4, maxY: 2, maxZ: 7 };
    const scopeBox: Aabb = { minX: -2, minY: -2, minZ: 0, maxX: 16, maxY: 16, maxZ: 12 };
    const stateRef = { hostRevision: 20, linkRevision: 8, toHost: IDENTITY };

    const booted = await bootInstalledHostGraph({
      workDir: dir,
      installedRoot,
      stateRef,
      onSceneCall: () => ({}),
    });

    type BootedCancelEnv = Layer.Success<ReturnType<typeof desktopHostLayer>> | RequestIdentity;

    const runInHost = <A, E>(eff: Effect.Effect<A, E, BootedCancelEnv>) =>
      settle(
        Effect.gen(function* () {
          const fleet = yield* RevitFleet;
          for (let i = 0; i < 50; i++) {
            const r = yield* fleet.roster;
            if (r.documents.length > 0) break;
            yield* Effect.sleep("20 millis");
          }
          return yield* eff;
        }).pipe(
          Effect.provideService(RequestIdentity, {
            requestId: "req-g1-stale-cancel",
            caller: { kind: "human", via: "local" },
            readOnly: false,
          }),
          Effect.provide(booted.services),
        ),
      );

    try {
      // 1) Pre-commit freshness recheck: stage capture at linkRevision=8, then bump live linkRevision=9
      //    so the post-reconcile freshness recheck sees a different basis -> MUST return stale and commit ZERO rows!
      const staleCapture = stageRevitCapture({
        stateDir: booted.stateDir,
        hostRevision: 20,
        linkRevision: 8,
        toHost: IDENTITY,
        scope: scopeBox,
        pendingIfc: {
          privateIfcPath: ifc4Path,
          elements: [
            {
              ifcGlobalId: "TS_G1_DIRECT_IFC_0001",
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        },
      });
      // Mutate live link revision BEFORE reconciliation finishes:
      stateRef.linkRevision = 9;

      const staleOutcome = await runInHost(
        Effect.gen(function* () {
          const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
          if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
          return yield* reconcileStagedDirectIfc({
            rawStaging: staleCapture.receipt,
            state: opening,
            deadlineMs: 10_000,
          });
        }),
      );
      expect(staleOutcome.kind).toBe("stale");
      expect(existsSync(staleCapture.dir)).toBe(false);
      // Verify ZERO observations were committed to SQLite!
      const committedAfterStale = await runInHost(
        Effect.gen(function* () {
          return yield* (yield* SpaceObservations).committedThrough;
        }),
      );
      expect(committedAfterStale).toBe(0);

      // 2) Real IN-FLIGHT mid-extraction cancellation on real constructive IFC (p07-f25.ifc, ~8-10s helper run):
      //    Plant a sibling run's scratch sentinel inside `<stagingRoot>/.ifc-helper/other-run-sentinel/keep.txt`.
      //    AbortController fires at 400 ms while pe_ifc_helper.py is actively extracting ->
      //    MUST fail promptly with Refused("space.cancelled", 499), kill helper tree, remove ONLY this Runner's
      //    owned `runner-*` scratch dir while preserving `other-run-sentinel/keep.txt` intact, and commit ZERO rows!
      const helperScratch = join(booted.stateDir, "cache", "space-staging", ".ifc-helper");
      const siblingRunDir = join(helperScratch, "other-run-sentinel");
      const siblingSentinel = join(siblingRunDir, "keep.txt");
      mkdirSync(siblingRunDir, { recursive: true });
      writeFileSync(siblingSentinel, "sibling-run-alive", "utf8");

      if (hasStagedHelper && existsSync(REAL_IFC2X3_SLOW)) {
        stateRef.linkRevision = 9;
        const slowCapture = stageRevitCapture({
          stateDir: booted.stateDir,
          hostRevision: 20,
          linkRevision: 9,
          toHost: IDENTITY,
          scope: {
            minX: -10000,
            minY: -10000,
            minZ: -10000,
            maxX: 10000,
            maxY: 10000,
            maxZ: 10000,
          },
          pendingIfc: {
            privateIfcPath: REAL_IFC2X3_SLOW,
            elements: [
              {
                ifcGlobalId: "G1_SLOW_CANCEL_DUMMY1",
                elementId: 91099,
                subjectUniqueId: "rvt-slow-1",
                category: "Walls",
                localBounds: beamLocal,
              },
            ],
          },
        });

        const ac = new AbortController();
        const t0 = performance.now();
        const timer = setTimeout(() => ac.abort("user cancelled mid-extraction"), 400);
        try {
          const cancelResult = await runInHost(
            Effect.gen(function* () {
              const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
              if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
              return yield* reconcileStagedDirectIfc({
                rawStaging: slowCapture.receipt,
                state: opening,
                deadlineMs: 25_000,
                signal: ac.signal,
              });
            }).pipe(Effect.result),
          );
          const elapsedMs = performance.now() - t0;
          expect(cancelResult._tag).toBe("Failure");
          if (cancelResult._tag === "Failure") {
            expect(cancelResult.failure).toBeInstanceOf(Refused);
            expect((cancelResult.failure as Refused).problem).toBe("space.cancelled");
            expect((cancelResult.failure as Refused).status).toBe(499);
          }
          expect(elapsedMs).toBeLessThan(6_000);
          expect(existsSync(slowCapture.dir)).toBe(false);
          // Owned `runner-*` scratch MUST be removed, while sibling run's scratch MUST survive intact!
          expect(readdirSync(helperScratch)).toEqual(["other-run-sentinel"]);
          expect(readFileSync(siblingSentinel, "utf8")).toBe("sibling-run-alive");
          const committedAfterCancel = await runInHost(
            Effect.gen(function* () {
              return yield* (yield* SpaceObservations).committedThrough;
            }),
          );
          expect(committedAfterCancel).toBe(0);
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      await booted.cleanup();
      // Even after full Runner shutdown, the sibling run's scratch files MUST still survive!
      const siblingAfterShutdown = join(
        booted.stateDir,
        "cache",
        "space-staging",
        ".ifc-helper",
        "other-run-sentinel",
        "keep.txt",
      );
      expect(existsSync(siblingAfterShutdown)).toBe(true);
      expect(readFileSync(siblingAfterShutdown, "utf8")).toBe("sibling-run-alive");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("Review3Repro F1: nonzero .NET ticks survive real Host/Runner roundtrip (unchanged reconciles, +1 tick fails closed)", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const hasStagedHelper = existsSync(join(STAGED_LINUX_HELPER, "python", "bin", "python3"));
    const dir = mkdtempSync(join(tmpdir(), "pe-g1-r3-f1-"));
    const installedRoot = join(dir, "installed");
    stageCleanInstalledRoot(installedRoot, hasStagedHelper);

    const ifcPath = join(dir, "r3-real-ticks.ifc");
    writeFileSync(ifcPath, SIMPLE_IFC4, "utf8");
    const st = statSync(ifcPath, { bigint: true });
    // Exact 64-bit .NET ticks (> Number.MAX_SAFE_INTEGER, ~639386...):
    const exactDotNetTicks = 621355968000000000n + st.mtimeNs / 100n;
    const beamLocal: Aabb = { minX: 0, minY: 0, minZ: 5, maxX: 4, maxY: 2, maxZ: 7 };
    const scopeBox: Aabb = { minX: -2, minY: -2, minZ: 0, maxX: 16, maxY: 16, maxZ: 12 };
    const stateRef = { hostRevision: 30, linkRevision: 10, toHost: IDENTITY };

    const booted = await bootInstalledHostGraph({
      workDir: dir,
      installedRoot,
      stateRef,
      onSceneCall: () => ({}),
    });

    const stageWithTicks = (rawTicksJson: string) => {
      const staged = stageRevitCapture({
        stateDir: booted.stateDir,
        hostRevision: stateRef.hostRevision,
        linkRevision: stateRef.linkRevision,
        toHost: IDENTITY,
        scope: scopeBox,
        pendingIfc: {
          privateIfcPath: ifcPath,
          elements: [
            {
              ifcGlobalId: "TS_G1_DIRECT_IFC_0001",
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        },
      });
      const manifestPath = join(staged.dir, "ifc-direct.json");
      const rawText = readFileSync(manifestPath, "utf8").replace(
        /"fileLastWriteUtcTicks":\s*(?:"[^"]*"|\d+)/,
        `"fileLastWriteUtcTicks":${rawTicksJson}`,
      );
      const rawBytes = encoder.encode(rawText);
      writeFileSync(manifestPath, rawBytes);
      staged.receipt.ifcDirect = { sha256: sha256Hex(rawBytes), byteLength: rawBytes.byteLength };
      return staged;
    };

    try {
      // Lossless decimal string 64-bit .NET ticks on an UNCHANGED file MUST reconcile through real Host + Runner!
      const unchangedCapture = stageWithTicks(`"${exactDotNetTicks.toString()}"`);
      const unchangedOut = await booted.runInHost(
        Effect.gen(function* () {
          const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
          if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
          return yield* reconcileStagedDirectIfc({
            rawStaging: unchangedCapture.receipt,
            state: opening,
            deadlineMs: 10_000,
          });
        }),
      );
      expect(unchangedOut.kind, JSON.stringify(unchangedOut)).toBe("reconciled");

      // Changing ticks by +1 single 100ns tick MUST fail closed with ifc-file-changed!
      const changedCapture = stageWithTicks(`"${(exactDotNetTicks + 1n).toString()}"`);
      const changedOut = await booted.runInHost(
        Effect.gen(function* () {
          const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
          if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
          return yield* reconcileStagedDirectIfc({
            rawStaging: changedCapture.receipt,
            state: opening,
            deadlineMs: 10_000,
          });
        }),
      );
      expect(changedOut.kind).toBe("fallback");
      if (changedOut.kind === "fallback") {
        expect(changedOut.fallbackReason).toBe("ifc-file-changed");
      }

      // Legacy raw numeric JSON ticks or "0" ticks MUST be refused cleanly (never silently rounded or disabled)!
      const rawNumCapture = stageWithTicks(exactDotNetTicks.toString());
      const rawNumOut = await booted.runInHost(
        Effect.gen(function* () {
          const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
          if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
          return yield* reconcileStagedDirectIfc({
            rawStaging: rawNumCapture.receipt,
            state: opening,
            deadlineMs: 10_000,
          });
        }),
      );
      expect(rawNumOut.kind).toBe("fallback");
      if (rawNumOut.kind === "fallback") {
        expect(rawNumOut.fallbackReason).toBe("ifc-manifest-invalid");
      }
    } finally {
      await booted.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("Review3Repro F4: cancellation during async sourcesNowFresh commits zero rows and cleans only owned staging token", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const hasStagedHelper = existsSync(join(STAGED_LINUX_HELPER, "python", "bin", "python3"));
    const dir = mkdtempSync(join(tmpdir(), "pe-g1-r3-f4-"));
    const installedRoot = join(dir, "installed");
    stageCleanInstalledRoot(installedRoot, hasStagedHelper);

    const ifcPath = join(dir, "confidential-r3-f4.ifc");
    writeFileSync(ifcPath, SIMPLE_IFC4, "utf8");
    const st = statSync(ifcPath, { bigint: true });
    const exactDotNetTicks = 621355968000000000n + st.mtimeNs / 100n;
    const beamLocal: Aabb = { minX: 0, minY: 0, minZ: 5, maxX: 4, maxY: 2, maxZ: 7 };
    const scopeBox: Aabb = { minX: -2, minY: -2, minZ: 0, maxX: 16, maxY: 16, maxZ: 12 };
    const stateRef = { hostRevision: 31, linkRevision: 11, toHost: IDENTITY };
    const ac = new AbortController();

    const booted = await bootInstalledHostGraph({
      workDir: dir,
      installedRoot,
      stateRef,
      onSceneCall: () => ({}),
      onStatusCall: () => {
        ac.abort("cancelled during async freshness check");
      },
    });

    try {
      const stagingRoot = join(booted.stateDir, "cache", "space-staging");
      mkdirSync(stagingRoot, { recursive: true });
      const siblingToken = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const siblingDir = join(stagingRoot, siblingToken);
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(join(siblingDir, "keep.txt"), "other-run", "utf8");

      const beforeCancelCommit = await booted.runInHost(
        Effect.gen(function* () {
          return yield* (yield* SpaceObservations).committedThrough;
        }),
      );
      const staged = stageRevitCapture({
        stateDir: booted.stateDir,
        hostRevision: stateRef.hostRevision,
        linkRevision: stateRef.linkRevision,
        toHost: IDENTITY,
        scope: scopeBox,
        pendingIfc: {
          privateIfcPath: ifcPath,
          elements: [
            {
              ifcGlobalId: "TS_G1_DIRECT_IFC_0001",
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        },
      });
      const manifestPath = join(staged.dir, "ifc-direct.json");
      const rawText = readFileSync(manifestPath, "utf8").replace(
        /"fileLastWriteUtcTicks":\s*(?:"[^"]*"|\d+)/,
        `"fileLastWriteUtcTicks":"${exactDotNetTicks.toString()}"`,
      );
      const rawBytes = encoder.encode(rawText);
      writeFileSync(manifestPath, rawBytes);
      staged.receipt.ifcDirect = { sha256: sha256Hex(rawBytes), byteLength: rawBytes.byteLength };

      const cancelFreshRes = await booted.runInHost(
        Effect.gen(function* () {
          const opening = liveModelState(yield* (yield* RevitFleet).roster, DOC);
          if (!opening || opening.kind !== "open") throw new Error("Expected open document.");
          return yield* reconcileStagedDirectIfc({
            rawStaging: staged.receipt,
            state: opening,
            deadlineMs: 10_000,
            signal: ac.signal,
          });
        }).pipe(Effect.result),
      );
      expect(cancelFreshRes._tag).toBe("Failure");
      if (cancelFreshRes._tag === "Failure") {
        expect(cancelFreshRes.failure).toBeInstanceOf(Refused);
        expect((cancelFreshRes.failure as Refused).problem).toBe("space.cancelled");
      }
      const afterCancelCommit = await booted.runInHost(
        Effect.gen(function* () {
          return yield* (yield* SpaceObservations).committedThrough;
        }),
      );
      expect(afterCancelCommit).toBe(beforeCancelCommit);
      const leftoverTokens = readdirSync(stagingRoot).filter(
        (n) => /^[0-9a-f]{32}$/.test(n) && n !== siblingToken,
      );
      expect(leftoverTokens).toEqual([]);
      expect(existsSync(join(siblingDir, "keep.txt"))).toBe(true);
    } finally {
      await booted.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("Review3Repro F5: discovery fallback in prefer-direct logs explicit path-free reason", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "pe-g1-r3-f5-"));
    const installedRoot = join(dir, "installed");
    stageCleanInstalledRoot(installedRoot, false);
    const beamLocal: Aabb = { minX: 0, minY: 0, minZ: 5, maxX: 4, maxY: 2, maxZ: 7 };
    const scopeBox: Aabb = { minX: -2, minY: -2, minZ: 0, maxX: 16, maxY: 16, maxZ: 12 };
    const stateRef = { hostRevision: 40, linkRevision: 12, toHost: IDENTITY };
    const booted = await bootInstalledHostGraph({
      workDir: dir,
      installedRoot,
      stateRef,
      onSceneCall: (_body, sd) => {
        const staged = stageRevitCapture({
          stateDir: sd,
          hostRevision: stateRef.hostRevision,
          linkRevision: stateRef.linkRevision,
          toHost: IDENTITY,
          scope: scopeBox,
          nativeIfcElements: [
            {
              elementId: 91001,
              subjectUniqueId: "rvt-ifc-beam-1",
              category: "Structural Framing",
              localBounds: beamLocal,
            },
          ],
        });
        return {
          evidence: { documentKey: DOC, staging: staged.receipt },
          scene: {
            work: {
              cumulativeApiHoldMilliseconds: 12,
              longestApiHoldMilliseconds: 12,
              directIfcFallbackReasons: ["ifc-import-transform-unavailable"],
            },
          },
        };
      },
    });
    const logs = captureLogs();
    try {
      const picAns = await booted.runInHost(
        answerSpace(
          {
            documentKey: DOC,
            question: {
              kind: "scene",
              scene: {
                focus: [],
                contextPaddingFt: 0,
                contextRepresentation: "meshes",
                bounds: scopeBox,
              },
            },
          },
          null,
          true,
        ).pipe(Effect.provide(logs.layer)),
      );
      expect(picAns.status).toBe("answered");
      const renderedLogs = logs.lines.map((l) => String(l.message));
      expect(
        renderedLogs.some(
          (m) =>
            m.includes("space.picture.ifc-fallback") &&
            m.includes("ifc-import-transform-unavailable"),
        ),
        `Expected explicit discovery fallback log line, got: ${JSON.stringify(renderedLogs)}`,
      ).toBe(true);
    } finally {
      await booted.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
