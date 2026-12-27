import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ControlledActive,
  DocumentInfo,
  ReadyBridgeObservation,
} from "@pe/host-contracts/pe-revit-contract";

export type SdkReply = {
  readonly exitCode?: number;
  readonly diagnostics?: readonly { code: string; detail: string; fix?: string }[];
  readonly result: unknown;
  readonly waitMs?: number;
};
export type SdkWorld = {
  readonly replies: Readonly<Record<string, SdkReply>>;
};

const PROGRAM = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const at = argv.indexOf("--");
if (argv.slice(0, 3).join(" ") !== "tool run pe-revit") {
  const rest = process.env.PATH.split(path.delimiter).filter((p) => p !== __dirname);
  const env = { ...process.env, PATH: rest.join(path.delimiter) };
  const ran = require("node:child_process").spawnSync("dotnet", argv, { stdio: "inherit", env });
  process.exit(ran.status ?? 1);
}
const args = argv.slice(at + 1);
const line = args.join(" ");
fs.appendFileSync(path.join(__dirname, "argv.log"), line + "\\n");
const world = JSON.parse(fs.readFileSync(path.join(__dirname, "world.json"), "utf8"));
const key = Object.keys(world.replies)
  .filter((k) => k.split(" ").every((word) => args.includes(word)))
  .sort((a, b) => b.split(" ").length - a.split(" ").length)[0];
if (!key) {
  process.stderr.write("fake SDK has no reply for: " + line);
  process.exit(1);
}
const { result: said, exitCode = 0, diagnostics = [], waitMs = 0 } = world.replies[key];
const revits = world.replies["session list"].result.sessions;
const named = (r) => args.includes(String(r.process.pid)) || args.includes(r.id);
const revit = revits.find(named) ?? revits[0];
const one = key === "session list" && revits.some(named);
const result = one ? { ...said, sessions: revits.filter(named) } : said;
const asked = args.indexOf("--request-id");
const envelope = {
  binary: { assembly: null, hostExecutable: null, informationalVersion: "0.0.0-test", origin: "checkout", sha256: null },
  command: { commandManifest: null, commandRoot: process.cwd(), commandRule: "checkout", cwd: process.cwd() },
  contract: { hash: "0".repeat(64), sdkVersion: "0.1.0-beta.260" },
  diagnostics: diagnostics.map((d) => ({ data: null, fix: null, ...d })),
  effect: null, exitCode, guide: "", nextSteps: [], related: [],
  resolved: { buildStamp: "test", how: null, id: revit.id, installedRoot: null, observedAtUtc: revit.observedAtUtc, origin: "checkout", payload: null, pid: revit.process.pid, processStartUtc: revit.process.processStartUtc, sourceRoot: null },
  result: asked < 0 ? result : { ...result, requestId: args[asked + 1] },
};
setTimeout(() => {
  process.stdout.write(JSON.stringify(envelope));
  process.exitCode = exitCode;
}, waitMs);
`;

export function fakeSdk(dir: string) {
  const bin = join(dir, "sdk-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "dotnet"), PROGRAM);
  chmodSync(join(bin, "dotnet"), 0o755);
  writeFileSync(join(bin, "argv.log"), "");
  return {
    bin,
    path: `${bin}:${process.env.PATH ?? ""}`,
    say: (world: SdkWorld) => writeFileSync(join(bin, "world.json"), JSON.stringify(world)),
    asked: () => readFileSync(join(bin, "argv.log"), "utf8").split("\n").filter(Boolean),
  };
}

export const openModel = (over: Partial<DocumentInfo> = {}): DocumentInfo => ({
  centralFreshnessAtObservation: null,
  centralPath: null,
  changeRevision: 1,
  fence: { incarnationId: "inc-1", keyEpoch: 1, openId: "open-Tower" },
  hosts: null,
  isActive: true,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  isWorkshared: false,
  key: "doc-tower" as DocumentInfo["key"],
  kind: "project",
  modelGuid: null,
  observedAtUtc: "2026-12-24T10:00:00.000Z",
  openId: "open-Tower",
  path: "/models/Tower.rvt",
  persistence: null,
  projectGuid: null,
  region: null,
  source: "doc-tower" as DocumentInfo["source"],
  stamp: { isModified: true, saves: 1 },
  supportedActions: null,
  title: "Tower",
  window: null,
  ...over,
});

export const openRevit = (
  world: { readonly id: string; readonly pid: number; readonly processStartUtc: string },
  documents: readonly DocumentInfo[],
  over: { bridge?: Partial<ReadyBridgeObservation> } = {},
): ControlledActive => ({
  case: "controlled-active",
  id: world.id,
  bridge: {
    bridge: "ready",
    documents,
    lineage: null,
    modal: null,
    phase: "ready",
    privateBytes: null,
    queue: null,
    sessionDescriptor: "sdk-descriptor",
    unresponsive: false,
    ...over.bridge,
  },
  custody: "controlled",
  detail: "ok",
  dialogs: null,
  execution: { allowed: true, code: null, detail: null },
  observedAtUtc: "2026-12-24T10:00:00.000Z",
  origin: "checkout",
  process: { pid: world.pid, processStartUtc: world.processStartUtc, executable: "Revit.exe" },
  project: null,
  receipt: {
    payload: "checkout",
    buildStamp: null,
    generationId: "gen",
    generationRoot: "/gen",
    overridePath: null,
    receiptPath: "/receipts/one.json",
  },
  shape: {
    payload: "checkout",
    posture: "background",
    purpose: "interactive",
    quarantine: false,
    reload: "hot",
  },
  worktree: "/tree",
  year: 2026,
});

export const sessionCensus = (sessions: readonly unknown[]) => ({
  result: {
    lifecycle: null,
    phase: "ok",
    processReadErrors: [],
    registryRoot: "/registry",
    requestId: null,
    sessions,
    state: "ok",
    unreadableReceipts: [],
  },
});
