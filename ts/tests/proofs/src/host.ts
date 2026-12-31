import {
  startHostInstance,
  type HostInstance,
  type HostInstanceOptions,
} from "@pe/host/scripts/host-instance.ts";
import type { DocumentActTarget } from "@pe/host-contracts/agent";
import { sameOpenFence, type ExecutionTarget } from "@pe/host-contracts/agent/target";
import type {
  HostOperationKey,
  OpRequestOf,
  OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { isReadEffect } from "@pe/host-contracts/contracts";
import { readPeError } from "@pe/host-contracts/pe-api";
import { commandTarget, commands } from "@pe/product-catalog/actions";
import { createPeClient } from "@pe/product-catalog/catalog";
import type { Product } from "@pe/product-catalog/contracts";
import {
  isAnyOperationKey,
  isTsOnlyOperationKey,
  type AnyOperationKey,
  type tsOnlyOperationSchemas,
} from "@pe/product-catalog/operations";
import { commandTable } from "@pe/host-contracts/agent/command-axes";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { ProofError, type Scope } from "./outcome.ts";

type Commands = typeof commands;
type Handles<P> = P extends { readonly readings: infer R } ? R[keyof R] : never;
type Handle =
  Handles<Product> extends infer R
    ? R extends {
        readonly handle: infer H extends { key: string; input: z.ZodType; data: z.ZodType };
      }
      ? H
      : never
    : never;
type ReadKey = Handle["key"];
type Local = typeof tsOnlyOperationSchemas;
export type Key = keyof Commands | AnyOperationKey | ReadKey;
type HandleOf<K> = Extract<Handle, { key: K }>;
export type Input<K extends Key> = K extends keyof Commands
  ? z.input<Commands[K]["input"]>
  : K extends keyof Local
    ? Local[K] extends { readonly request: { readonly Type: infer I } }
      ? I
      : {}
    : K extends HostOperationKey
      ? OpRequestOf<K>
      : Omit<z.input<HandleOf<K>["input"]>, "target">;
export type Output<K extends Key> = K extends keyof Commands
  ? Commands[K] extends { result: z.ZodType }
    ? z.output<Commands[K]["result"]>
    : unknown
  : K extends keyof Local
    ? Local[K] extends { readonly response: { readonly Type: infer O } }
      ? O
      : unknown
    : K extends HostOperationKey
      ? OpResponseOf<K>
      : z.output<HandleOf<K>["data"]>;
type Staged = {
  [K in keyof Commands]: Commands[K] extends { authoredInput: z.ZodType } ? K : never;
}[keyof Commands];
type Edit<K extends Staged> = Commands[K] extends { authoredInput: infer I extends z.ZodType }
  ? z.input<I>
  : never;

type DocumentTarget = Extract<ExecutionTarget, { kind: "document" }>;
type Answer =
  | { ok: true; value: unknown; id?: string }
  | { ok: false; code: string; message: string };

const REFRESH = "read.refresh-needed";

export function routeOf(key: string): "actions.admit" | "operation.call" | "reads.value" {
  const effect = (commandTable as Readonly<Record<string, { effect: string }>>)[key]?.effect;
  if (Object.hasOwn(commands, key) || (effect && !isReadEffect(effect))) return "actions.admit";
  return isAnyOperationKey(key) ? "operation.call" : "reads.value";
}

const hostOwned = (key: string, document?: DocumentTarget) =>
  isTsOnlyOperationKey(key) &&
  !Object.hasOwn(commands, key) &&
  !(document && key === "settings.tiers.write");

export async function startHost(options: HostInstanceOptions, { evidence, cleanup }: Scope) {
  const instance = await startHostInstance({ ...options, evidence });
  cleanup(`the Host at ${instance.url} stops`, instance.stop);
  return instance;
}

export function proofHost(
  instance: Pick<HostInstance, "url" | "pid" | "fetch"> & { paths?: { log: string } },
  signal: AbortSignal,
  document?: DocumentTarget,
) {
  const call = async (target: string | URL, init?: RequestInit) => {
    try {
      return await instance.fetch(target, { ...init, signal });
    } catch (error) {
      signal.throwIfAborted();
      await delay(500);
      try {
        process.kill(instance.pid, 0);
      } catch {
        const log = instance.paths
          ? readFileSync(instance.paths.log, "utf8").slice(-16_000)
          : instance.url;
        throw new ProofError("assertion-failed", `The Host exited.\n${log}`, { cause: error });
      }
      throw error;
    }
  };
  const client = createPeClient(instance.url, call);
  const scoped = document && {
    headers: { "x-pe-document-key": encodeURIComponent(document.key) },
  };

  const answer = async (response: Response): Promise<Answer> => {
    if (response.ok) return { ok: true, value: await response.json() };
    return { ok: false, ...(await readPeError(response)) };
  };

  async function read(key: string, input: object): Promise<Answer> {
    if (routeOf(key) === "operation.call")
      return answer(
        await client.response("operation.call", { body: { key, request: input } }, scoped),
      );
    const args = document ? { ...input, target: document.key } : input;
    for (;;) {
      const got = await answer(await client.response("reads.value", { body: { read: key, args } }));
      if (got.ok) return { ok: true, value: (got.value as { value: unknown }).value };
      if (got.code !== REFRESH) return got;
      await delay(500, undefined, { signal });
    }
  }

  async function act(key: string, input: object): Promise<Answer> {
    const id = randomUUID();
    const body = {
      id,
      key,
      input: { ...input },
      target: hostOwned(key, document)
        ? ({ kind: "host" } as const)
        : commandTarget(key, { ...input }, document && { target: document }),
    };
    const admitted = await answer(await client.response("actions.admit", { body }));
    if (!admitted.ok) return admitted;
    type Row = { state: string; result?: unknown; error?: string };
    let row = admitted.value as Row;
    while (row.state === "running") {
      const rows = await answer(
        await client.response("actions.read", { query: { id, wait: "10000" } }),
      );
      if (!rows.ok) return rows;
      const next = (rows.value as Row[])[0];
      if (!next) throw Error(`The Host lost the receipt of ${key} (${id}).`);
      row = next;
    }
    return row.state === "succeeded"
      ? { ok: true, value: row.result, id }
      : { ok: false, code: row.state, message: row.error ?? JSON.stringify(row, null, 2) };
  }

  const ask = (key: string, input: object) =>
    routeOf(key) === "actions.admit" ? act(key, input) : read(key, input);

  async function accepted(key: string, input: object) {
    const got = await ask(key, input);
    if (!got.ok) throw new ProofError("assertion-failed", `${key} ${got.code}: ${got.message}`);
    return got;
  }
  const run = async <K extends Key>(key: K, input: Input<K>) =>
    (await accepted(key, input as object)).value as Output<K>;

  return {
    url: instance.url,
    fetch: call,
    run,
    async refuses<K extends Key>(key: K, input: Input<K>) {
      const got = await ask(key, input as object);
      if (got.ok) throw new ProofError("assertion-failed", `${key} was accepted, not refused.`);
      return { code: got.code, message: got.message };
    },
    async stage<K extends Staged>(key: K, edit: Edit<K>): Promise<Output<K>> {
      if (!document) throw Error(`${key} is staged in a document, and this Host has none.`);
      const plan = commandTable[key as keyof typeof commandTable];
      const route = (commands[key] as unknown as { work: { route: string } }).work.route;
      const at = { params: { route }, query: { target: document.key } };
      const revision = async () =>
        ((await client.call("work.get", at)) as unknown as { revision: number }).revision;
      const body = {
        expectedRevision: await revision(),
        press: randomUUID(),
        label: key,
        patches: [{ path: ["writeIntent", key, "edit"], value: { value: edit } }],
      };
      await client.call("work.apply", { ...at, body } as never);
      const work = {
        work: {
          key: { binding: "document", route, target: document.key },
          revision: await revision(),
        },
      };
      const preview = await accepted((plan as { plan: string }).plan, work);
      return run(key, { ...work, previewRef: preview.id } as Input<K>);
    },
  };
}

export type ProofHost = ReturnType<typeof proofHost>;

export async function untilListed(
  instance: Parameters<typeof proofHost>[0],
  opened: DocumentActTarget,
  path: string,
  signal: AbortSignal,
  limitMs = 60_000,
) {
  const started = performance.now();
  const late = AbortSignal.timeout(limitMs);
  const either = AbortSignal.any([signal, late]);
  const host = proofHost(instance, either);
  let listed: unknown[] = [];
  try {
    for (;;) {
      const { sessions } = await host.run("host.topology", {});
      const open = sessions.flatMap(({ openDocuments }) => openDocuments ?? []);
      if (
        open.some(
          ({ key, fence }) => key === opened.key && fence && sameOpenFence(fence, opened.fence),
        )
      )
        break;
      listed = open.map(({ key, fence, path }) => ({ key, fence, path }));
      await delay(50, undefined, { signal: either });
    }
  } catch (cause) {
    if (!late.aborted || signal.aborted) throw cause;
    throw new ProofError(
      "infrastructure-error",
      `The Host did not list ${path} in ${limitMs / 1000} s.\nOpened: ${JSON.stringify(opened)}\nThe Host lists: ${JSON.stringify(listed)}`,
      { cause },
    );
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  console.log(`The Host listed ${path} ${seconds} s after Revit had opened it.`);
}
