import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { readDocument } from "@pe/mcps/documents";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { InProcDoor, RequestIdentityValue } from "@pe/host-core";
import type { RevitAgentClient, RevitPipeClient } from "@positive-energy/sdk-client/client";
import { OpenFenceSchema, type OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { z } from "zod";
import { reads, writes, operatorReads, operatorWrites, eventMethods } from "../../sdk/revit.ts";
import { nouns } from "../../sdk/sdk.ts";
import type { DesktopHostConfigValue } from "../desktop-config.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  sessionOwnedByConfig,
} from "../local/revit-transport.ts";

const modes = ["read", "preview", "commit"] as const;
const target = z.strictObject({
  source: z
    .string()
    .regex(/\S/)
    .max(1024 * 1024)
    .optional(),
  member: z.string().min(1).optional(),
  input: z.json().optional(),
  mode: z.enum(modes).default("read"),
  allowIrreversible: z.boolean().default(false),
  optIn: z.array(z.string()).optional(),
  expectedFence: OpenFenceSchema.optional(),
});
const valid = (r: z.infer<typeof target>) =>
  Boolean(r.source) !== Boolean(r.member) && (!r.allowIrreversible || r.mode === "commit");
const child = target.extend({ independent: z.boolean().optional() }).refine(valid);
export const requestSchema = target
  .extend({
    language: z.enum(["ts", "cs"]),
    sessionId: z.string().min(1).optional(),
    documentKey: z.string().min(1).optional(),
    timeoutMs: z.int().positive().max(600000).default(120000),
  })
  .refine(valid, "Choose source or member. Irreversible calls require commit.")
  .refine((r) => !r.member || r.member.startsWith(r.language + ":"), "Member language mismatch");
export type RunRequest = z.infer<typeof requestSchema>;

export function typescript(request: RunRequest) {
  if (request.source) return request.source;
  const direct =
    /^ts:@(?:positive-energy\/sdk-client|pe\/revit)#(?:RevitAgentClient\.)?([a-zA-Z]+)$/.exec(
      request.member!,
    )?.[1];
  if (
    direct &&
    [
      ...reads,
      ...writes,
      ...operatorReads,
      ...operatorWrites,
      ...eventMethods,
      "invokeOp",
      "getOp",
      "servePing",
      "listSessions",
      "seatRevits",
      "seatStatus",
      "seatDialogs",
    ].includes(direct)
  ) {
    return `import {revit} from "@pe/revit"; export default (input:unknown) => revit().${direct}(input)`;
  }
  const name = /^ts:@pe\/ducts[.#]([A-Za-z_$][\w$]*)$/.exec(request.member!)?.[1];
  if (!name) throw Error("Expected ts:@pe/ducts#<export> or a public Revit SDK member");
  return `import {${name} as member} from "@pe/ducts"; export default (input:unknown) => member(input)`;
}

export function desktopPipe(operator: RevitAgentClient, config: DesktopHostConfigValue) {
  return async (sessionId?: string) => {
    const sessions = (await operator.listSessions({ liveOnly: true })).filter(
      (s) =>
        sessionOwnedByConfig(s, config) &&
        (!sessionId || s.launchId === sessionId) &&
        findPeProduct(s)?.pipeName,
    );
    if (sessions.length !== 1) throw Error("Choose one live Pe.Tools session with sessionId");
    return operator.forPipe(findPeProduct(sessions[0]!)!.pipeName!, PE_TOOLS_PRODUCT_ID);
  };
}

export interface Bridge {
  operator: RevitAgentClient;
  pipe: (sessionId?: string) => Promise<RevitPipeClient>;
  door?: InProcDoor;
  podlessRuns?: string;
}

export function runBridge(
  bridge: Bridge,
  parent: RunRequest,
  identity: RequestIdentityValue,
  signal: AbortSignal,
) {
  let selected: Promise<RevitPipeClient> | undefined;
  let previewed = false;
  let pinned = parent.expectedFence;
  const active = new Map<string, RevitPipeClient>();
  const cancel = () => {
    for (const [id, pipe] of active) void pipe.cancelOp(id).catch(() => {});
  };
  const dispatch = async (id: string, method: string, input: unknown) => {
    signal.throwIfAborted();
    if (method === "documents.read") {
      if (!parent.source) throw Error("Document extraction requires a source run");
      return readDocument(input as Parameters<typeof readDocument>[0], async (documentKey) => {
        if (!bridge.door) throw Error("Host unavailable");
        const answer = await bridge.door
          .client(identity)
          .invoke(
            "operation.call",
            { body: { key: "settings.tiers.read", request: { owner: "read-document" } } },
            { signal, headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: documentKey } },
          );
        const { tiers } = z
          .object({ tiers: z.array(z.object({ tier: z.string(), home: z.string().nullish() })) })
          .parse(answer);
        return tiers.find((t) => t.tier === "project")?.home ?? null;
      });
    }
    if (method.startsWith("host.")) {
      if (!parent.source) throw Error("Host calls require a source run");
      const key = z.enum(nouns).parse(method.slice(5));
      if (
        key !== "operation.call" &&
        httpRoutes[key].policy.effect !== "Read" &&
        parent.mode !== "commit"
      )
        throw Error("Host writes require commit");
      if (!bridge.door) throw Error("Host unavailable");
      return bridge.door
        .client({ ...identity, requestId: crypto.randomUUID() })
        .invoke(key, input, {
          signal,
          headers: {
            ...(parent.documentKey && { [HOST_RPC_DOCUMENT_KEY_HEADER]: parent.documentKey }),
            ...(parent.sessionId && { [HOST_RPC_BRIDGE_SESSION_HEADER]: parent.sessionId }),
          },
        });
    }
    const { operator } = bridge;
    const operatorMethod = z.enum([...operatorReads, ...operatorWrites]).safeParse(method).data;
    if (operatorMethod) {
      if (z.enum(operatorWrites).safeParse(method).success && parent.mode !== "commit")
        throw Error("Operator writes require commit");
      if ((method === "stopSession" || method === "resetSession") && !parent.allowIrreversible)
        throw Error("Set allowIrreversible on the parent commit");
      if (operatorMethod === "getSessionStatus")
        return operator.getSessionStatus(z.string().parse(input), undefined, signal);
      if (operatorMethod === "getClaim" || operatorMethod === "reconcileClaim") {
        const { productId, requestId } = z
          .object({ productId: z.string(), requestId: z.string() })
          .parse(input);
        return operator[operatorMethod](productId, requestId, undefined, signal);
      }
      if (operatorMethod === "releaseSession") {
        const { launchId, holdId } = z
          .object({ launchId: z.string(), holdId: z.string() })
          .parse(input);
        return operator.releaseSession(launchId, holdId, undefined, signal);
      }
      return Reflect.apply(operator[operatorMethod], operator, [input, signal]);
    }
    switch (method) {
      case "servePing":
        return operator.servePing(signal);
      case "listSessions":
        return operator.listSessions({ liveOnly: true }, signal);
      case "seatRevits":
        return operator.seatRevits(signal);
      case "seatStatus":
        return operator.seatStatus(signal);
      case "seatDialogs":
        return operator.seatDialogs(z.int().parse(input), signal);
    }
    const cs = method === "runCsharp" ? child.parse(input) : undefined;
    const raw =
      method === "invokeOp"
        ? z
            .strictObject({
              opName: z.string().min(1),
              input: z.json().optional(),
              expectedFence: OpenFenceSchema.optional(),
            })
            .parse(input)
        : undefined;
    if (raw) {
      if (parent.mode !== "commit" || !parent.allowIrreversible)
        throw Error("Raw operations require commit and allowIrreversible on the parent");
      if (raw.opName.trim().toLowerCase() === "pe.run") throw Error("Use runCsharp for pe.run");
    } else if (cs) {
      if (
        modes.indexOf(cs.mode) > modes.indexOf(parent.mode) ||
        (cs.allowIrreversible && !parent.allowIrreversible)
      )
        throw Error("Child exceeds parent mode or irreversible permission");
      if (cs.mode === "preview") {
        if (previewed && !cs.independent) throw Error("Second preview requires independent: true");
        previewed = true;
      }
    } else if (z.enum(eventMethods).safeParse(method).success) {
      if ((method === "cancelOp" || method === "ackEvents") && parent.mode !== "commit")
        throw Error("Operator writes require commit");
    } else if (method !== "getOp") {
      const write = z.enum(writes).safeParse(method).success;
      if (!write) z.enum(reads).parse(method);
      if (write && parent.mode !== "commit") throw Error("Child exceeds parent mode");
      if (
        ["saveDocument", "saveFork", "closeDocument", "reloadDocument", "reopenDocument"].includes(
          method,
        ) &&
        !parent.allowIrreversible
      )
        throw Error("Set allowIrreversible on the parent commit");
    }
    const pipe = await (selected ??= bridge.pipe(parent.sessionId));
    signal.throwIfAborted();
    active.set(id, pipe);
    try {
      if (raw)
        return await pipe.invokeOp({
          ...raw,
          requestId: id,
          expectedFence: parent.expectedFence ?? raw.expectedFence,
          timeoutMs: parent.timeoutMs,
        });
      if (method === "cancelOp") return pipe.cancelOp(z.string().parse(input));
      if (method === "ackEvents") return pipe.ackEvents(z.int().parse(input), signal);
      if (method === "subscribeEvents" || method === "watchEvents") {
        const options = z
          .object({ afterCursor: z.int().optional(), maxInFlight: z.int().optional() })
          .parse(input ?? {});
        if (method === "subscribeEvents")
          return pipe.subscribeEvents(options.afterCursor, options.maxInFlight, signal);
        const stream = pipe.watchEvents({ ...options, signal });
        try {
          return await stream.next();
        } finally {
          await stream.return();
        }
      }
      if (method === "getOp") return await pipe.getOp(z.string().parse(input), { signal });
      if (cs) {
        const { expectedFence, independent: _independent, ...body } = cs;
        let fence = parent.expectedFence ?? expectedFence ?? pinned;
        if (!fence && (parent.documentKey || cs.mode !== "read")) {
          const { documents } = await pipe.listDocs(signal);
          const targets = documents.filter((doc) =>
            parent.documentKey ? doc.key.id === parent.documentKey : doc.isActive,
          );
          if (targets.length !== 1) throw Error("Select an open document or provide expectedFence");
          fence = targets[0]!.fence;
        }
        if (parent.documentKey && fence?.documentKeyId !== parent.documentKey)
          throw Error("Run document mismatch");
        if (
          fence &&
          pinned &&
          (fence.documentKeyId !== pinned.documentKeyId ||
            fence.openIncarnationId !== pinned.openIncarnationId ||
            fence.openSequence !== pinned.openSequence ||
            fence.keyEpoch !== pinned.keyEpoch)
        )
          throw Error("Child must target the parent's document opening");
        pinned ??= fence;
        signal.throwIfAborted();
        const envelope: OpEnvelope = await pipe.invokeOp({
          requestId: id,
          opName: "pe.run",
          input: body,
          expectedFence: fence,
          timeoutMs: parent.timeoutMs,
        });
        if (envelope.verdict !== "committed")
          throw Object.assign(Error(envelope.error?.message ?? envelope.verdict), { envelope });
        return envelope.result;
      }
      switch (method) {
        case "listDocs":
          return await pipe.listDocs(signal);
        case "ping":
          return await pipe.ping(signal);
        case "getStatus":
          return await pipe.getStatus(signal);
        case "listCloudRecent":
          return await pipe.listCloudRecent({ requestId: id });
        case "probeCloudSso":
          return await pipe.probeCloudSso({ requestId: id });
        default: {
          const key = z.enum([...reads, ...writes]).parse(method);
          return await Reflect.apply(pipe[key], pipe, [input, { requestId: id }]);
        }
      }
    } finally {
      active.delete(id);
    }
  };
  return { dispatch, cancel };
}
