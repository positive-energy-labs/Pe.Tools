import { parseProcessStartUtcToTicks } from "@pe/host-contracts/node/service-identity";
import type {
  PublicSessionObservation,
  TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const CANONICAL_JSON_PATH = resolve(
  import.meta.dirname,
  "../../packages/host-contracts/node_modules/@positive-energy/sdk-client/dist/canonicalJson.js",
);

export type SdkReply = {
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly peCode?: string;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly waitMs?: number;
};

export type SdkWorld = {
  readonly replies: Readonly<Record<string, SdkReply>>;
};

const PROGRAM = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const argv = process.argv.slice(2);
let args = null;
if (argv.slice(0, 3).join(" ") === "tool run pe-sdk") {
  const at = argv.indexOf("--");
  args = at >= 0 ? argv.slice(at + 1) : [];
} else if (
  argv[0] === "--roll-forward" &&
  typeof argv[2] === "string" &&
  path.basename(argv[2]).toLowerCase() === "pe-sdk.dll"
) {
  args = argv.slice(3);
}
if (!args) {
  const rest = (process.env.PATH || "").split(path.delimiter).filter((p) => p !== __dirname);
  const env = { ...process.env, PATH: rest.join(path.delimiter) };
  const ran = require("node:child_process").spawnSync("dotnet", argv, { stdio: "inherit", env });
  process.exit(ran.status ?? 1);
}
if (args[0] !== "serve" || !args.includes("--stdio")) {
  process.stderr.write("fake SDK expects: pe-sdk serve --stdio, got: " + args.join(" ") + "\\n");
  process.exit(2);
}

const logPath = path.join(__dirname, "argv.log");
const worldPath = path.join(__dirname, "world.json");
const closedDocs = new Set();
let worldRev = null;

function loadWorld() {
  try {
    const world = JSON.parse(fs.readFileSync(worldPath, "utf8"));
    if (world.rev !== worldRev) {
      closedDocs.clear();
      worldRev = world.rev;
    }
    return world;
  } catch {
    return { replies: {} };
  }
}

function resolveReply(world, method, params) {
  const replies = world.replies || {};
  if (method === "serve.ping") return { result: { ok: true, protocolMajor: 1 } };
  if (method === "ops.invoke" && params && typeof params.opName === "string") {
    const opKey = "op:" + params.opName;
    if (replies[opKey]) return replies[opKey];
  }
  if (method === "seat.dialogs" && params && typeof params.pid === "number") {
    const pidKey = "seat.dialogs:" + params.pid;
    if (replies[pidKey]) return replies[pidKey];
  }
  if (replies[method]) return replies[method];
  if (method === "process.verify") {
    const listed = (replies["session list"] || {}).result || [];
    const row = listed.find((session) => session.process && session.process.pid === params.pid);
    return {
      result: {
        pid: params.pid,
        alive: Boolean(row),
        matched: Boolean(row),
        liveness: row ? "alive" : "exited",
        actualStartTimeUtcTicks: row ? row.process.startTimeUtcTicks : null,
        actualExecutablePath: row ? row.process.executablePath : null,
      },
    };
  }
  const alias = {
    "sessions.list": "session list",
    "session.start": "session start",
    "session.stop": "session stop",
    "session.reset": "session reset",
    "docs.list": "doc list",
    "seat.dialogs": "session dialogs",
    "seat.acquire": "seat acquire",
    "seat.release": "seat release",
    "seat.dismiss": "session dialogs --dismiss",
    "seat.press": "session dialogs --press",
    "seat.capture": "seat capture",
    "ops.invoke": "op invoke",
    "ops.get": "op result",
  }[method];
  if (alias && replies[alias]) return replies[alias];
  return null;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  fs.appendFileSync(logPath, JSON.stringify({ method, params: params ?? null }) + "\\n");
  const world = loadWorld();
  const matched = resolveReply(world, method, params);
  if (!matched) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "fake SDK has no reply for: " + method, retryable: false },
    }) + "\\n");
    return;
  }
  const waitMs = matched.waitMs || 0;
  const send = () => {
    if (matched.error) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: {
          code: matched.error.code ?? -32000,
          message: matched.error.message,
          peCode: matched.error.peCode,
          retryable: false,
          ...(matched.error.data !== undefined ? { data: matched.error.data } : {}),
        },
      }) + "\\n");
      return;
    }
    let result = matched.result;
    if (method === "sessions.list" && result && !Array.isArray(result) && Array.isArray(result.sessions)) {
      result = result.sessions;
    }
    if (method === "docs.list" && result) {
      const documents = Array.isArray(result) ? result : result.documents;
      if (Array.isArray(documents)) {
        result = {
          documents: documents.filter((doc) => !closedDocs.has(doc && doc.key && doc.key.id)),
        };
      }
    }
    if (
      method === "ops.invoke" &&
      params &&
      params.opName === "docs.close" &&
      result &&
      result.result &&
      result.result.closed === true &&
      typeof result.result.documentKeyId === "string"
    ) {
      closedDocs.add(result.result.documentKeyId);
    }
    if (
      method === "ops.invoke" &&
      result &&
      typeof result === "object" &&
      params &&
      typeof params.requestId === "string"
    ) {
      const { computeOpRequestDigest } = require(${JSON.stringify(CANONICAL_JSON_PATH)});
      const opName = typeof params.opName === "string" ? params.opName : result.opName;
      const digest = computeOpRequestDigest(
        opName,
        params.input ?? null,
        params.expectedFence ?? null,
        params.constraints ?? null,
      );
      const isEnvelope = typeof result.verdict === "string";
      result = isEnvelope
        ? {
            ...result,
            requestId: params.requestId,
            opName,
            requestDigest: digest,
            effectClass: result.effectClass || "sessionMutating",
          }
        : {
            requestId: params.requestId,
            productId: "Pe.Tools",
            opName,
            effectClass: "readOnly",
            requestDigest: digest,
            verdict: "committed",
            effectKnowledge: "confirmed",
            responseAvailability: "available",
            admittedAtUtc: new Date().toISOString(),
            resultJson: JSON.stringify(result),
          };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  };
  if (waitMs > 0) setTimeout(send, waitMs);
  else send();
});
`;

export function fakeSdk(dir: string) {
  const bin = join(dir, "sdk-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "dotnet"), PROGRAM);
  chmodSync(join(bin, "dotnet"), 0o755);
  writeFileSync(join(bin, "argv.log"), "");
  let rev = 0;
  return {
    bin,
    path: `${bin}:${process.env.PATH ?? ""}`,
    say: (world: SdkWorld) =>
      writeFileSync(join(bin, "world.json"), JSON.stringify({ ...world, rev: ++rev })),
    asked: () =>
      readFileSync(join(bin, "argv.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            const entry = JSON.parse(line) as { method: string; params: unknown };
            return `${entry.method} ${JSON.stringify(entry.params ?? {})}`;
          } catch {
            return line;
          }
        }),
    calls: () =>
      readFileSync(join(bin, "argv.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          (line) => JSON.parse(line) as { method: string; params: Record<string, unknown> | null },
        ),
  };
}

export function isolatedRevitState(dir: string, sdk: ReturnType<typeof fakeSdk>) {
  return {
    kind: "isolated" as const,
    recentsFile: join(dir, "recents.json"),
    stateRoot: join(dir, "sdk"),
    sessionFilesRoot: join(dir, "sdk", "sessions"),
    sdkEnv: {
      PE_SDK_STATE_ROOT: join(dir, "sdk"),
      PATH: sdk.path,
    },
  };
}

export const openModel = (
  over: {
    readonly key?: string;
    readonly title?: string;
    readonly path?: string | null;
    readonly isActive?: boolean;
    readonly isWorkshared?: boolean;
    readonly isDetached?: boolean;
    readonly isFamily?: boolean;
    readonly isCloud?: boolean;
    readonly cloudRegion?: string | null;
    readonly cloudProjectGuid?: string | null;
    readonly cloudModelGuid?: string | null;
    readonly openIncarnationId?: string;
    readonly openSequence?: number;
    readonly revisionSequence?: number;
    readonly isDisposableCopy?: boolean;
  } = {},
): TrackedDocumentSummary => {
  const key = over.key ?? "doc-tower";
  return {
    key: {
      id: key,
      kind: over.isFamily ? "family" : "project",
      title: over.title ?? "Tower",
      modelPath: over.path === undefined ? "/models/Tower.rvt" : over.path,
      centralPath: null,
      cloudRegion: over.cloudRegion ?? (over.isCloud ? "US" : null),
      cloudProjectGuid:
        over.cloudProjectGuid ?? (over.isCloud ? "11111111-1111-1111-1111-111111111111" : null),
      cloudModelGuid:
        over.cloudModelGuid ?? (over.isCloud ? "22222222-2222-2222-2222-222222222222" : null),
      isDetached: over.isDetached ?? false,
      isWorkshared: over.isWorkshared ?? false,
      isCentral: false,
    },
    fence: {
      documentKeyId: key,
      openIncarnationId: over.openIncarnationId ?? "inc-1",
      openSequence: over.openSequence ?? 1,
      revisionSequence: over.revisionSequence ?? 1,
    },
    isActive: over.isActive ?? true,
    openedAtUtc: "2026-12-24T10:00:00.000Z",
    basis: null,
    ...(over.isDisposableCopy ? { isDisposableCopy: true } : {}),
  };
};

export const openRevit = (
  world: { readonly id: string; readonly pid: number; readonly processStartUtc: string },
  _documents: readonly TrackedDocumentSummary[] = [],
  over: Partial<PublicSessionObservation> & {
    readonly unresponsive?: boolean;
    readonly pipeName?: string | null;
  } = {},
): PublicSessionObservation => {
  const pipeName =
    over.pipeName !== undefined
      ? over.pipeName
      : over.unresponsive
        ? null
        : `pe-sdk-${world.id}-${world.pid}`;
  return {
    launchId: world.id,
    revitMajorYear: over.revitMajorYear ?? 2026,
    revitProductVersion: over.revitProductVersion ?? "2026.0",
    runtimeTfm: over.runtimeTfm ?? "net8.0-windows",
    shape: over.shape ?? "isolated",
    process: {
      pid: world.pid,
      startTimeUtcTicks: parseProcessStartUtcToTicks(world.processStartUtc) ?? "639022536000000000",
      executablePath: "Revit.exe",
    },
    state: over.state ?? "ready",
    custody: over.custody ?? "operator",
    products:
      over.products ??
      (pipeName
        ? [
            {
              productId: "Pe.Tools",
              productSlug: "PeTools",
              agentId: `agent-${world.id}`,
              pipeName,
            },
          ]
        : []),
    createdAtUtc: over.createdAtUtc ?? "2026-12-24T10:00:00.000Z",
    lane: over.lane ?? "dev",
    sourceRoot: over.sourceRoot ?? null,
    installedRoot: over.installedRoot ?? null,
    buildStamp: over.buildStamp ?? "test",
    disposable: over.disposable ?? false,
    ...over,
  };
};

export const sessionCensus = (sessions: readonly PublicSessionObservation[]): SdkReply => ({
  result: [...sessions],
});
