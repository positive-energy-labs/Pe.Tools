import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Artifact = { artifactPath: string; sha256: string; bytes: number };
export function payload(value: unknown, root: string) {
  const json = JSON.stringify(value ?? null);
  const bytes = Buffer.byteLength(json);
  if (bytes <= 1024 * 1024) return value;
  const artifactPath = join(root, randomUUID());
  writeFileSync(artifactPath, json, { flag: "wx" });
  return { artifactPath, sha256: createHash("sha256").update(json).digest("hex"), bytes };
}

export function readArtifact<T = unknown>(handle: Artifact): T {
  const data = readFileSync(handle.artifactPath);
  if (
    data.length !== handle.bytes ||
    createHash("sha256").update(data).digest("hex") !== handle.sha256
  )
    throw Error("Run artifact digest mismatch");
  return JSON.parse(data.toString());
}

export const context = new AsyncLocalStorage<{ runId: string; root: string }>();
const waiting = new Map<string, PromiseWithResolvers<unknown>>();
export function respond({ id, error, result }: { id: string; error?: string; result?: unknown }) {
  const pending = waiting.get(id);
  waiting.delete(id);
  if (error !== undefined) pending?.reject(Error(error));
  else pending?.resolve(result);
}

export function call<T>(method: string, input?: unknown): Promise<T> {
  const { runId, root } = context.getStore()!;
  const id = randomUUID();
  const promise = Promise.withResolvers<unknown>();
  const value = payload(input, root);
  waiting.set(id, promise);
  process.send!({ runId, id, method, input: value, spilled: value !== input });
  return promise.promise as Promise<T>;
}
