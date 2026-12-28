import type { Caller } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { credentialRegistry, reveal, type Secret } from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const contexts = new Map<Secret, { slot: string; caller: Caller }>();

export function mintContext(caller: Caller): Secret {
  const slot = `context:${randomUUID()}`;
  const token = credentialRegistry.read(slot, () => randomBytes(32).toString("base64url"));
  contexts.set(token, { slot, caller });
  return token;
}

export function retireContext(token: Secret): void {
  const context = contexts.get(token);
  if (!context) return;
  contexts.delete(token);
  credentialRegistry.release(context.slot, token);
}

export async function withMintedContext<T>(
  caller: Caller,
  run: (rawToken: string) => Promise<T>,
): Promise<T> {
  const token = mintContext(caller);
  try {
    return await run(reveal(token));
  } finally {
    retireContext(token);
  }
}

export function contextCallerOf(rawHeader: string | undefined): Caller | undefined {
  const token = credentialRegistry.find(rawHeader, (secret) => contexts.has(secret));
  return token ? contexts.get(token)?.caller : undefined;
}

export function writeTerminalContext(rootPath: string, serviceName: string) {
  delete process.env[HOST_CONTEXT_VARIABLE];
  const token = mintContext({ kind: "human", via: "cli" });
  const path = hostContextTokenPath(rootPath, serviceName);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, reveal(token), { mode: 0o600 });
  return {
    retire() {
      try {
        if (existsSync(path) && readFileSync(path, "utf8") === reveal(token)) rmSync(path);
      } finally {
        retireContext(token);
      }
    },
  };
}
