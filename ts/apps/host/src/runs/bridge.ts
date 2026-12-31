import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { peaIndex } from "@pe/mcps";
import { readDocument } from "@pe/mcps/documents";
import { parseContributionKey } from "@pe/host-contracts/agent";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { InProcDoor, RequestIdentityValue } from "@pe/host-core";
import {
  RevitAgentRpcError,
  RevitRequestNotSentError,
  type RevitAgentClient,
  type RevitPipeClient,
} from "@positive-energy/sdk-client/client";
import {
  OpenFenceSchema,
  type OpEnvelope,
  type OpenFence,
  type ProcessIdentity,
} from "@positive-energy/sdk-client/protocol";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { reads, writes, operatorReads, operatorWrites, eventMethods } from "../../sdk/revit.ts";
import { nouns } from "../../sdk/sdk.ts";
import { parseActionAdmission } from "../admission-target-error.ts";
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
    runId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .optional(),
    language: z.enum(["ts", "cs"]).optional(),
    sessionId: z.string().min(1).optional(),
    documentKey: z.string().min(1).optional(),
    timeoutMs: z.int().positive().max(600000).default(120000),
  })
  .refine(valid, "Choose source or member. Irreversible calls require commit.")
  .transform((r, ctx) => {
    if (r.member) {
      if (r.member.startsWith("cs:")) return { ...r, language: "cs" as const };
      if (r.member.startsWith("ts:") || r.member.startsWith("route:"))
        return { ...r, language: "ts" as const };
      const script = parseContributionKey(r.member);
      ctx.addIssue({
        code: "custom",
        path: ["member"],
        message:
          script?.kind === "script"
            ? `Run this Pod script in a TypeScript commit run with host("pages.launch", { body: { key: ${JSON.stringify(r.member)}, ${script.path.endsWith(".ts") ? "" : 'target: { kind: "document", key, fence, session: sessionId }, '}input: { input: args } } }). See skill:general/build-pod.`
            : "Use the member ID from find, starting with cs:, ts: or route:",
      });
    } else if (r.language) return { ...r, language: r.language };
    else
      ctx.addIssue({
        code: "custom",
        path: ["language"],
        message: 'Specify language ("ts" or "cs")',
      });
    return z.NEVER;
  });
export type RunRequest = z.infer<typeof requestSchema>;

type MemberParam = { name: string; optional: boolean; primitive: boolean };
function parseSignature(signature: string): MemberParam[] | null {
  const open = signature.indexOf("(");
  if (open < 0) return null;
  let depth = 0,
    start = open + 1;
  const parts: string[] = [];
  for (let i = open; i < signature.length; i++) {
    const ch = signature[i]!;
    if ("({[<".includes(ch)) depth++;
    else if (")}]>".includes(ch) && --depth === 0) {
      const last = signature.slice(start, i).trim();
      if (last) parts.push(last);
      return parts.map((part) => {
        const m = /^([A-Za-z_$][\w$]*)(\?)?\s*:\s*(.+)$/.exec(part);
        if (!m) return { name: part, optional: false, primitive: false };
        const primitive = /^(?:number|string|boolean)(?:\s*\|\s*(?:null|undefined))*$/.test(
          m[3]!.trim(),
        );
        return { name: m[1]!, optional: Boolean(m[2]), primitive };
      });
    } else if (ch === "," && depth === 1) {
      parts.push(signature.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}
const ductsSymbols = new Map(
  peaIndex.symbols
    .filter((s) => s.id.startsWith("ts:@pe/ducts#"))
    .map((s) => [
      s.name,
      { kind: s.kind, params: s.kind === "function" ? parseSignature(s.signature) : null },
    ]),
);

export function typescript(request: RunRequest) {
  if (request.source) return request.source;
  const route = /^route:([a-z0-9.-]+)$/.exec(request.member!)?.[1];
  if (route) {
    const key = nouns.find((n) => n === route);
    if (!key)
      return `export default () => { throw Error(${JSON.stringify(`Unknown Host route "${request.member}". Valid routes: ${nouns.join(", ")}`)}); }`;
    const hasBody = httpRoutes[key].method !== "GET";
    return `import { host } from "@pe/sdk";
export default (input: unknown) => {
  const rec = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  const req = !rec ? {} : "body" in rec || "params" in rec || "query" in rec ? rec : ${hasBody ? "{ body: rec }" : "{ query: rec }"};
  return host(${JSON.stringify(key)}, req as never);
};`;
  }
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
  const indexed = ductsSymbols.get(name);
  if (indexed?.kind === "type")
    return `export default () => { throw Error(${JSON.stringify(`ts:@pe/ducts#${name} is a type, not a callable member`)}); }`;
  const meta = JSON.stringify(indexed?.params ?? null);
  return `import {${name} as member} from "@pe/ducts";
const hasNaN = (v: unknown): boolean => typeof v === "number" ? Number.isNaN(v) : Array.isArray(v) ? v.some(hasNaN) : !!v && typeof v === "object" && Object.values(v).some(hasNaN);
const runtimeParams = (fn: Function) => {
  const m = /^(?:async\\s+)?(?:function(?:\\s+[\\w$]*)?\\s*)?\\(([^)]*)\\)/.exec(Function.prototype.toString.call(fn).trim());
  const raw = m?.[1]?.trim();
  return !m ? null : !raw ? [] : raw.split(",").map((p) => { const [l, r] = p.split("="); return { name: (l ?? "").trim().replace(/^\\.\\.\\./, ""), optional: r !== undefined, primitive: false }; });
};
export default (input: unknown) => {
  const name = ${JSON.stringify(name)};
  if (typeof member !== "function") {
    if (member === undefined) throw Error("Unknown @pe/ducts export: " + name);
    if (input !== undefined) throw Error("@pe/ducts#" + name + " is not a function");
    return member;
  }
  const params = ${meta} ?? runtimeParams(member);
  const min = params ? params.filter((p: { optional: boolean }) => !p.optional).length : member.length;
  const max = params ? params.length : member.length;
  const sig = params ? name + "(" + params.map((p: { name: string; optional: boolean }) => p.name + (p.optional ? "?" : "")).join(", ") + ")" : name;
  const plain = typeof input === "object" && input !== null && !Array.isArray(input);
  let args: unknown[];
  if (max === 0) {
    if (input !== undefined && !(Array.isArray(input) && input.length === 0)) throw Error(sig + " takes no arguments");
    args = [];
  } else if (max === 1) {
    if (min === 1 && input === undefined) throw Error(sig + " requires 1 argument");
    if (Array.isArray(input) && params?.[0]?.primitive) {
      if (input.length !== 1) throw Error(sig + " expects 1 argument, got " + input.length);
      args = [input[0]];
    } else if (plain && params?.[0]?.primitive) {
      const rec = input as Record<string, unknown>, ks = Object.keys(rec);
      if (ks.length !== 1 || !(params[0].name in rec)) throw Error(sig + " expects " + params[0].name + ", got {" + ks.join(", ") + "}");
      args = [rec[params[0].name]];
    } else args = [input];
  } else if (Array.isArray(input)) {
    if (input.length < min || input.length > max) throw Error(sig + " expects " + (min === max ? min : min + ".." + max) + " arguments, got " + input.length);
    args = input;
  } else if (plain && params) {
    const rec = input as Record<string, unknown>, ks = Object.keys(rec);
    const names = new Set(params.map((p: { name: string }) => p.name));
    const unknown = ks.filter((k) => !names.has(k));
    const missing = params.filter((p: { name: string; optional: boolean }) => !p.optional && rec[p.name] === undefined).map((p: { name: string }) => p.name);
    if (min > 1 || params[0]?.primitive) {
      if (unknown.length) throw Error(sig + " got unknown argument(s): " + unknown.join(", "));
      if (missing.length) throw Error(sig + " missing required argument(s): " + missing.join(", "));
      args = params.map((p: { name: string }) => rec[p.name]);
    } else if (ks.length > 1 && !unknown.length && !missing.length) args = params.map((p: { name: string }) => rec[p.name]);
    else args = [input];
  } else {
    if (min > 1) throw Error(sig + " expects " + (min === max ? min : min + ".." + max) + " arguments; pass an array or object");
    if (min === 1 && input === undefined) throw Error(sig + " requires " + (params?.[0]?.name ?? "an argument"));
    args = input === undefined ? [] : [input];
  }
  const out = (member as (...a: unknown[]) => unknown)(...args);
  if (hasNaN(out)) throw Error(sig + " produced NaN; check argument types and values");
  return out;
};`;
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
    const session = sessions[0]!;
    return {
      ...operator.forPipe(findPeProduct(session)!.pipeName!, PE_TOOLS_PRODUCT_ID),
      revitProcess: session.process,
    };
  };
}

type RunPipe = RevitPipeClient & { readonly revitProcess?: ProcessIdentity | null };

export interface Bridge {
  operator: RevitAgentClient;
  pipe: (sessionId?: string) => Promise<RunPipe>;
  door?: InProcDoor;
  podlessRuns?: string;
}

type FenceHint = {
  changes?: { after?: { basis?: { key?: string; revision?: number } } };
  nativeEvidence?: { documentKey?: string; revision?: number; after?: { fence?: unknown } };
};
const settled = (e?: OpEnvelope | null) =>
  !!e && e.verdict !== "pending" && e.verdict !== "running";
const sameOpening = (a: OpenFence, b: OpenFence) =>
  a.documentKeyId === b.documentKeyId &&
  a.openIncarnationId === b.openIncarnationId &&
  a.openSequence === b.openSequence &&
  a.keyEpoch === b.keyEpoch;
const nextFence = (pin: OpenFence, env: OpEnvelope): OpenFence | undefined => {
  const b = (env.result as FenceHint | null)?.changes?.after?.basis;
  if (typeof b?.revision === "number" && b.revision >= pin.revisionSequence)
    return !b.key || b.key === pin.documentKeyId
      ? { ...pin, revisionSequence: b.revision }
      : undefined;
  const n = (env.metadata as FenceHint | null)?.nativeEvidence;
  if (!n || (n.documentKey && n.documentKey !== pin.documentKeyId)) return undefined;
  const f = OpenFenceSchema.safeParse(n.after?.fence);
  if (f.success && sameOpening(f.data, pin)) return f.data;
  if (typeof n.revision === "number" && n.revision >= pin.revisionSequence)
    return { ...pin, revisionSequence: n.revision };
};
export async function fetchClaim(
  pipe: RevitPipeClient,
  id: string,
  reason?: string,
  closing?: AbortSignal,
) {
  const res =
    reason !== undefined
      ? await pipe.cancelOp(id, { reason, signal: AbortSignal.timeout(350) }).catch(() => undefined)
      : undefined;
  if (settled(res?.currentEnvelope)) return res!.currentEnvelope!;
  let missing = 0;
  for (;;) {
    const got = await pipe.getOp(id, { signal: AbortSignal.timeout(350) }).catch(() => undefined);
    if (settled(got)) return got!;
    if (reason === undefined || closing?.aborted) return null;
    if (got) missing = 0;
    else if (!res?.currentEnvelope || ++missing >= 3) return null;
    await delay(150);
  }
}

export function runBridge(
  bridge: Bridge,
  parent: RunRequest & { runId: string },
  identity: RequestIdentityValue,
  signal: AbortSignal,
) {
  const hostIdentity = () => ({ ...identity, requestId: crypto.randomUUID(), runId: parent.runId });
  let selected: Promise<RunPipe> | undefined;
  let previewed = false;
  let pinned = parent.expectedFence;
  const unsettled = new Map<string, RevitPipeClient>();
  const envelopes = new Map<string, OpEnvelope>();
  const save = (id: string, env: OpEnvelope) => (
    settled(env) && unsettled.delete(id),
    envelopes.set(id, env),
    env
  );
  const reconcile = async (reason?: string, closing?: AbortSignal) =>
    new Map(
      await Promise.all(
        [...unsettled].map(async ([id, pipe]) => {
          const env = (await fetchClaim(pipe, id, reason, closing)) ?? envelopes.get(id);
          return [id, env ? save(id, env) : null] as const;
        }),
      ),
    );
  const invoke = async (pipe: RunPipe, id: string, call: () => Promise<OpEnvelope>) => {
    unsettled.set(id, pipe);
    try {
      return save(id, await call());
    } catch (e) {
      if (e instanceof RevitRequestNotSentError) {
        unsettled.delete(id);
        throw e;
      }
      if (e instanceof RevitAgentRpcError && settled(e.opEnvelope)) return save(id, e.opEnvelope!);
      const got = !signal.aborted ? await fetchClaim(pipe, id) : null;
      if (got) return save(id, got);
      if (
        e instanceof RevitAgentRpcError &&
        e.peError?.code === "REVIT_NOT_READY" &&
        !signal.aborted
      ) {
        const process = pipe.revitProcess;
        const observed =
          process?.startTimeUtcTicks &&
          (await bridge.operator
            .verifyProcess(
              { pid: process.pid, expectedStartTimeUtcTicks: process.startTimeUtcTicks },
              AbortSignal.timeout(1000),
            )
            .catch(() => undefined));
        const reason =
          observed && observed.liveness === "dead"
            ? `Revit closed during step ${id}. Unsaved changes in that Revit are gone.`
            : `Lost contact with Revit during step ${id}.`;
        throw Error(
          `${reason} The step's outcome is unknown. Check which documents are open and what was saved before running again.`,
          { cause: e },
        );
      }
      throw e;
    }
  };
  const dispatch = async (id: string, method: string, input: unknown) => {
    signal.throwIfAborted();
    if (method === "documents.read") {
      if (!parent.source) throw Error("Document extraction requires a source run");
      return readDocument(input as Parameters<typeof readDocument>[0], async (documentKey) => {
        if (!bridge.door) throw Error("Host unavailable");
        const answer = await bridge.door
          .client(hostIdentity())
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
      const key = z.enum(nouns).parse(method.slice(5));
      if (!parent.source && parent.member !== "route:" + key)
        throw Error("Host calls require a source run");
      if (
        (key !== "operation.call" || !parent.source) &&
        httpRoutes[key].policy.effect !== "Read" &&
        parent.mode !== "commit"
      )
        throw Error("Host writes require commit");
      if (!bridge.door) throw Error("Host unavailable");
      if (key === "actions.admit" && input && typeof input === "object" && "body" in input)
        parseActionAdmission(input.body);
      return bridge.door.client(hostIdentity()).invoke(key, input, {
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
    let isWrite = false;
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
      isWrite = z.enum(writes).safeParse(method).success;
      if (!isWrite) z.enum(reads).parse(method);
      if (isWrite && parent.mode !== "commit") throw Error("Child exceeds parent mode");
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
    if (raw) {
      if (raw.expectedFence && pinned && !sameOpening(raw.expectedFence, pinned))
        throw Error("Child must target the parent's document opening");
      return await invoke(pipe, id, () =>
        pipe.invokeOp({
          ...raw,
          requestId: id,
          expectedFence: pinned ?? raw.expectedFence,
          timeoutMs: parent.timeoutMs,
        }),
      );
    }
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
      if (expectedFence && pinned && !sameOpening(expectedFence, pinned))
        throw Error("Child must target the parent's document opening");
      let fence = pinned ?? expectedFence;
      if (!fence && (parent.documentKey || cs.mode !== "read")) {
        const targets = (await pipe.listDocs(signal)).documents.filter((doc) =>
          parent.documentKey ? doc.key.id === parent.documentKey : doc.isActive,
        );
        if (targets.length !== 1) throw Error("Select an open document or provide expectedFence");
        fence = targets[0]!.fence;
      }
      if (
        parent.documentKey &&
        (expectedFence?.documentKeyId ?? fence?.documentKeyId) !== parent.documentKey
      )
        throw Error("Run document mismatch");
      pinned ??= fence;
      signal.throwIfAborted();
      const envelope = await invoke(pipe, id, () =>
        pipe.invokeOp({
          requestId: id,
          opName: "pe.run",
          input: body,
          expectedFence: fence,
          timeoutMs: parent.timeoutMs,
        }),
      );
      if (envelope.verdict !== "committed")
        throw Object.assign(Error(envelope.error?.message ?? envelope.verdict), { envelope });
      if (pinned && (cs.mode === "commit" || envelope.effectKnowledge === "confirmed"))
        pinned =
          nextFence(pinned, envelope) ??
          (await pipe.listDocs(signal).catch(() => undefined))?.documents.find((d) =>
            sameOpening(d.fence, pinned!),
          )?.fence ??
          pinned;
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
        if (isWrite) unsettled.set(id, pipe);
        try {
          const out = await Reflect.apply(pipe[key], pipe, [input, { requestId: id }]);
          unsettled.delete(id);
          const f = OpenFenceSchema.safeParse(
            (out as { document?: { fence?: unknown } } | null)?.document?.fence,
          );
          if (pinned && f.success && sameOpening(f.data, pinned)) pinned = f.data;
          return out;
        } catch (error) {
          if (error instanceof RevitRequestNotSentError) unsettled.delete(id);
          throw error;
        }
      }
    }
  };
  return {
    dispatch,
    reconcile,
    envelopeOf: (id: string) => envelopes.get(id),
    isUnsettled: (id: string) => unsettled.has(id),
  };
}
