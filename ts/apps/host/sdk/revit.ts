import type { RevitAgentClient, RevitPipeClient } from "@positive-energy/sdk-client/client";
import type { OpEnvelope, OpenFence } from "@positive-energy/sdk-client/protocol";
import { call, type Artifact } from "./ipc.ts";

export type Csharp = ({ source: string } | { member: string }) & {
  input?: unknown;
  mode?: "read" | "preview" | "commit";
  allowIrreversible?: boolean;
  optIn?: readonly string[];
  independent?: boolean;
  expectedFence?: OpenFence;
};
export function runCsharp<T = unknown>(request: Csharp) {
  return call<{
    runId: string;
    verdict: string;
    result?: T;
    resultArtifact?: Artifact;
    output?: string;
    error?: { code: string; message: string };
  }>("runCsharp", request);
}

export const reads = [
  "listDocs",
  "getStatus",
  "ping",
  "getDocumentHoldings",
  "getDocumentChanges",
  "listUnsyncedHeld",
  "searchCloud",
  "listCloudRecent",
  "probeCloudSso",
  "listCloudVersions",
] as const;
export const writes = [
  "openDocument",
  "closeDocument",
  "reloadDocument",
  "cloneDocument",
  "reopenDocument",
  "saveDocument",
  "saveFork",
  "downloadCloudVersion",
] as const;
export const operatorReads = [
  "getSessionLogs",
  "getSessionStatus",
  "listRevitInstalls",
  "seatCapture",
  "getClaim",
] as const;
export const operatorWrites = [
  "startSession",
  "stopSession",
  "resetSession",
  "matchSession",
  "releaseSession",
  "reconcileClaim",
  "seatAcquire",
  "seatRelease",
  "seatPress",
  "seatDismiss",
  "seatFocus",
  "seatGesture",
] as const;
export const eventMethods = ["cancelOp", "ackEvents", "subscribeEvents", "watchEvents"] as const;
type Methods = Pick<RevitPipeClient, (typeof reads)[number] | (typeof writes)[number]> &
  Pick<
    RevitAgentClient,
    | (typeof operatorReads)[number]
    | (typeof operatorWrites)[number]
    | "servePing"
    | "listSessions"
    | "seatRevits"
    | "seatStatus"
    | "seatDialogs"
  >;
type Revit = {
  [K in Exclude<keyof Methods, "getClaim" | "reconcileClaim" | "releaseSession">]: (
    ...args: Parameters<Methods[K]> extends [infer A, ...unknown[]]
      ? [A]
      : [Parameters<Methods[K]>[0]?]
  ) => ReturnType<Methods[K]>;
} & {
  getClaim(input: {
    productId: string;
    requestId: string;
  }): ReturnType<RevitAgentClient["getClaim"]>;
  reconcileClaim(input: {
    productId: string;
    requestId: string;
  }): ReturnType<RevitAgentClient["reconcileClaim"]>;
  releaseSession(input: {
    launchId: string;
    holdId: string;
  }): ReturnType<RevitAgentClient["releaseSession"]>;
  cancelOp(requestId: string): ReturnType<RevitPipeClient["cancelOp"]>;
  ackEvents(cursor: number): ReturnType<RevitPipeClient["ackEvents"]>;
  subscribeEvents(options?: {
    afterCursor?: number;
    maxInFlight?: number;
  }): ReturnType<RevitPipeClient["subscribeEvents"]>;
  watchEvents(options?: {
    afterCursor?: number;
    maxInFlight?: number;
  }): ReturnType<ReturnType<RevitPipeClient["watchEvents"]>["next"]>;
  runCsharp: typeof runCsharp;
  invokeOp(request: {
    opName: string;
    input?: unknown;
    expectedFence?: OpenFence;
  }): Promise<OpEnvelope>;
  getOp(requestId: string): Promise<OpEnvelope>;
};
const client = new Proxy(
  { runCsharp },
  {
    get(target, key) {
      if (key === "then") return undefined;
      return key === "runCsharp" ? target.runCsharp : (input?: unknown) => call(String(key), input);
    },
  },
) as Revit;
export const revit = Object.assign(() => client, { runCsharp });
