import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Observed, Touched } from "@pe/host-contracts/agent";
import { BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import { Deferred, Effect } from "effect";
import { recordDecodedTerminal } from "../src/action-dispatch.ts";
import {
  followSdkOp,
  type SdkEndpoint,
  type SdkOpAvailability,
} from "../src/sdk-bridge-transport.ts";
import { settle } from "./effect-test.ts";

interface FixtureBridgeServer {
  readonly endpoint: SdkEndpoint;
  readonly replies: Map<string, string>;
  readonly server: Server;
}

let sharedBridge: Promise<FixtureBridgeServer> | undefined;

function getFixtureBridge(): Promise<FixtureBridgeServer> {
  sharedBridge ??= new Promise<FixtureBridgeServer>((resolve, reject) => {
    const token = randomUUID();
    const replies = new Map<string, string>();
    const server = createServer((req, res) => {
      if (req.headers[BridgeWireRoutes.TokenHeader.toLowerCase()] !== token) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { requestId: string };
        const raw = replies.get(parsed.requestId);
        replies.delete(parsed.requestId);
        if (!raw) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(raw);
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      const { port } = server.address() as AddressInfo;
      resolve({ endpoint: { port, token }, replies, server });
    });
  });
  return sharedBridge;
}

/**
 * Deliver a simulated Revit bridge HTTP reply over loopback HTTP through production `followSdkOp`
 * so test fixtures mint `VerifiedNativeEvidence` strictly via the real HTTP `arrayBuffer()` wire
 * transport and module-private bridge decoder (P29-CONTRACT.md A3, C4, C5).
 */
export async function recordBridgeWireReply(
  requestId: string,
  key: string,
  reply: {
    readonly verdict?: "ok" | "failed" | "cancelled" | "refused";
    readonly code?: string;
    readonly detail?: string;
    readonly result?: unknown;
    readonly touched?: Touched;
    readonly evidence?: Observed;
  } = {},
): Promise<string> {
  const verdict = reply.verdict ?? "ok";
  const raw = JSON.stringify({
    verdict,
    requestId,
    key,
    ...(reply.code !== undefined ? { code: reply.code } : {}),
    ...(reply.detail !== undefined ? { detail: reply.detail } : {}),
    ...(verdict === "ok" ? { result: reply.result ?? null } : {}),
    ...(reply.touched !== undefined ? { touched: reply.touched } : {}),
    ...(reply.evidence !== undefined ? { evidence: reply.evidence } : {}),
  });
  const bridge = await getFixtureBridge();
  bridge.replies.set(requestId, raw);
  const body = JSON.stringify({ requestId, key, body: {} });
  const decoded = await settle(
    Effect.gen(function* () {
      const available = yield* Deferred.make<SdkOpAvailability>();
      return yield* followSdkOp(
        bridge.endpoint,
        requestId,
        key,
        body,
        available,
        () => Effect.void,
      );
    }),
  );
  if (!decoded.terminal || !decoded.wireEvidence)
    throw Error(`Simulated bridge reply for '${key}' failed wire decode`);
  await recordDecodedTerminal(requestId, {
    transport: "bridge",
    ...decoded.terminal,
    wireEvidence: decoded.wireEvidence,
  });
  return raw;
}
