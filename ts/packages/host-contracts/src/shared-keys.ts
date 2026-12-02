/**
 * Secrets by role (ADR 0037 rule 9). A key is asked for by what it is for, never by a provider
 * record's id. Every reader resolves the person's own value first, then the firm home's
 * `keys.json` (a flat `{ role: value }` map), then refuses with a typed reason: never a default.
 */
import { z } from "zod";
import { firmHome, noFirmHomeText } from "./product-paths.ts";
import { homeKind, read, type StateRoot } from "./kinds.ts";
import {
  minimumKnownCredentialLength,
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "./credential-read.ts";

/** Frozen: these are the names a firm writes into `keys.json` (homes freeze shape 9). */
export const keyRoles = ["openai.api-key", "anthropic.api-key", "llamaparse.api-key"] as const;
/** `posthog.api-key` is the dev lane's ingest key: a firm file may carry it, a coworker never needs it. */
export type KeyRole = (typeof keyRoles)[number] | "posthog.api-key";
/** The model key each lab harness spends. */
export const harnessKeyRole = {
  claude: "anthropic.api-key",
  codex: "openai.api-key",
} as const satisfies Record<string, KeyRole>;

// Eight characters excludes placeholders and is a lower bound, not a provider format check.
export const minimumInferenceKeyLength = minimumKnownCredentialLength;
export type KeyRefusal = "no-shared-root" | "no-shared-key" | "keys-unreadable" | "key-too-short";
export type ResolvedKey = { value: Secret; from: "user" | "shared" } | { refused: KeyRefusal };

const keysFile = z.record(z.string(), z.string().trim().min(1));
const keysKind = homeKind({
  schema: keysFile,
  place: () => "Firm keys",
  segments: () => ["keys.json"],
});

/**
 * FOOTGUN: keys.json is plaintext on a shared mount, readable by anyone with drive access, by the
 * owner's explicit choice ("i wont say this is a nice path, but having an easy thing like this is
 * useful in the many non-standards situation real life has"). Decode here and nowhere else; a
 * value leaves only to the reader that asked for it by role, never into Work, receipts, logs, Pea
 * context, telemetry or error text. A refusal names the file, never its bytes.
 */
function sharedKeys(
  machine: StateRoot,
): { keys: Record<string, string> } | { refused: KeyRefusal } {
  const root = firmHome().root;
  if (root === null) return { refused: "no-shared-root" };
  // An authored file: one that does not decode is kept and refused, and its reason stays unread
  // here because a decode reason can quote the bytes.
  const result = read(keysKind.in({ root, tier: "firm", machine }));
  return result.kind === "ok"
    ? { keys: result.value }
    : result.kind === "missing"
      ? { keys: {} }
      : { refused: "keys-unreadable" };
}

/** The person's own key wins; else the firm key of that role; else a typed refusal. */
export function resolveKey(
  user: string | null | undefined,
  role: KeyRole,
  machine: StateRoot,
): ResolvedKey {
  const own = readCredential(`provider:local:${role}`, () => user?.trim() || undefined);
  const valid = (value: Secret) =>
    (role !== "openai.api-key" && role !== "anthropic.api-key") ||
    reveal(value).length >= minimumInferenceKeyLength;
  if (own) return valid(own) ? { value: own, from: "user" } : { refused: "key-too-short" };
  const shared = sharedKeys(machine);
  if ("refused" in shared) {
    if (shared.refused === "no-shared-root") releaseCredential(`provider:firm:${role}`);
    return shared;
  }
  const value = readCredential(`provider:firm:${role}`, () =>
    Object.hasOwn(shared.keys, role) ? shared.keys[role] : undefined,
  );
  if (!value) return { refused: "no-shared-key" };
  return valid(value) ? { value, from: "shared" } : { refused: "key-too-short" };
}

/** What a refusal says to a person: the reason and where it looked, never a key byte. */
export const keyRefusalText = (refused: KeyRefusal, role: KeyRole): string =>
  refused === "no-shared-root"
    ? `No key '${role}': none of your own. ${noFirmHomeText(firmHome())}`
    : refused === "no-shared-key"
      ? `No key '${role}': none of your own, and the firm keys.json has no '${role}'.`
      : refused === "key-too-short"
        ? `The key for '${role}' must be at least ${minimumInferenceKeyLength} characters.`
        : `No key '${role}': the firm keys.json is unreadable or not a flat { role: value } map.`;
