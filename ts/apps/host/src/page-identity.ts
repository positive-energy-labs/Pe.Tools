import type { Caller } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import {
  credentialRegistry,
  diagnosticSecrets,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const contexts = new Map<Secret, { slot: string; caller: Caller }>();
const RECENT_RETIRED_LIMIT = 256;
const retiredCredentials: string[] = [];
diagnosticSecrets.register(() => retiredCredentials);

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
  retiredCredentials.push(reveal(token));
  if (retiredCredentials.length > RECENT_RETIRED_LIMIT) retiredCredentials.shift();
  credentialRegistry.release(context.slot, token);
}

/** Resolve a host-minted caller context token presented on `x-pe-context`. */
export function contextCallerOf(rawHeader: string | undefined): Caller | undefined {
  const token = credentialRegistry.find(rawHeader);
  return token ? contexts.get(token)?.caller : undefined;
}

/** Write the local CLI terminal context token beside the host's service receipt. */
export function writeTerminalContext(rootPath: string, serviceName: string) {
  // The host never calls itself under a context it inherited from the shell that started it.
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
