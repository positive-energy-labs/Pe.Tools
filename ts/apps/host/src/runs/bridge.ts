import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { InProcDoor, RequestIdentityValue } from "@pe/host-core";
import type { RevitAgentClient, RevitPipeClient } from "@positive-energy/sdk-client/client";
import { OpenFenceSchema, type OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { z } from "zod";
import { reads, writes } from "../../sdk/revit.ts";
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
  const direct = /^ts:@(?:positive-energy\/sdk-client|pe\/revit)#([a-zA-Z]+)$/.exec(
    request.member!,
  )?.[1];
  if (
    direct &&
    [
      ...reads,
      ...writes,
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
    if (method.startsWith("host.")) {
      const key = z.enum(nouns).parse(method.slice(5));
      if (httpRoutes[key].policy.effect !== "Read" && parent.mode !== "commit")
        throw Error("Host writes require commit");
      if (!bridge.door) throw Error("Host unavailable");
      return bridge.door.client({ ...identity, requestId: id }).invoke(key, input);
    }
    const { operator } = bridge;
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
