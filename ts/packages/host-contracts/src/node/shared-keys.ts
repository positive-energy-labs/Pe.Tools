import { z } from "zod";
import {
  credentialRegistry,
  minimumKnownCredentialLength,
  reveal,
  type Secret,
} from "../credential-read.ts";
import type { StateRoot, Stored } from "../storage-types.ts";
import { homeKind, read } from "./kinds.ts";
import { firmHome } from "./product-paths.ts";

const keyRoles = ["openai.api-key", "anthropic.api-key", "llamaparse.api-key"] as const;
export type KeyRole = (typeof keyRoles)[number] | "posthog.api-key";

export const minimumInferenceKeyLength = minimumKnownCredentialLength;
export type KeyRefusal = "no-shared-root" | "no-shared-key" | "keys-unreadable" | "key-too-short";
type ResolvedKey = { value: Secret; from: "user" | "shared" } | { refused: KeyRefusal };

const keysFile = z.record(z.string(), z.string().trim().min(1));
const keysKind = homeKind({
  schema: keysFile,
  place: () => "Firm keys",
  segments: () => ["keys.json"],
});

type SharedKeys = { keys: Record<string, string> } | { refused: KeyRefusal };
function sharedKeys(machine: StateRoot): SharedKeys {
  const root = firmHome().root;
  if (root === null) return { refused: "no-shared-root" };
  return interpretKeys(read(keysKind.in({ root, tier: "firm", machine })));
}

function interpretKeys(result: Stored<Record<string, string>>): SharedKeys {
  return result.kind === "ok"
    ? { keys: result.value }
    : result.kind === "missing"
      ? { keys: {} }
      : { refused: "keys-unreadable" };
}

const validKey = (role: KeyRole, value: Secret) =>
  (role !== "openai.api-key" && role !== "anthropic.api-key") ||
  reveal(value).length >= minimumInferenceKeyLength;

function keyForRole(shared: SharedKeys, role: KeyRole): ResolvedKey {
  const slot = `provider:firm:${role}`;
  if ("refused" in shared) {
    if (shared.refused === "no-shared-root") credentialRegistry.release(slot);
    return shared;
  }
  const value = credentialRegistry.read(slot, () =>
    Object.hasOwn(shared.keys, role) ? shared.keys[role] : undefined,
  );
  return !value
    ? { refused: "no-shared-key" }
    : !validKey(role, value)
      ? { refused: "key-too-short" }
      : { value, from: "shared" };
}

export function resolveKey(
  user: string | null | undefined,
  role: KeyRole,
  machine: StateRoot,
): ResolvedKey {
  const own = credentialRegistry.read(`provider:local:${role}`, () => user?.trim() || undefined);
  if (own) return validKey(role, own) ? { value: own, from: "user" } : { refused: "key-too-short" };
  return keyForRole(sharedKeys(machine), role);
}
