import { reveal } from "@pe/host-contracts/credential-read";
import { resolveKey, type KeyRole } from "@pe/host-contracts/node/shared-keys";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { CredentialError, Credentials } from "@pe/host-core";
import { Effect, Layer } from "effect";
import { apertureStatus } from "../aperture-gateway.ts";
import { hostState } from "../host-ownership.ts";

export interface CredentialSlotEntry {
  readonly header: string;
  readonly value: string;
  readonly expired?: boolean;
}

export interface DesktopCredentialsOptions {
  /** Machine state root for resolving firm `keys.json` (defaults to `hostState()`). */
  readonly stateRoot?: () => StateRoot;
  /** Environment map to read user API keys from (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional explicit slot overrides (e.g. Aperture or test slots). Secrets never leave this adapter. */
  readonly slots?: Readonly<Record<string, CredentialSlotEntry | undefined>>;
  /** Optional custom Aperture gateway origin lookup (defaults to `apertureStatus()`). */
  readonly resolveApertureOrigin?: () => Promise<string | null>;
}

interface KeySlotSpec {
  readonly role: KeyRole;
  readonly envVar: string;
  readonly header: string;
  readonly prefix: string;
}

const KEY_SLOTS: Readonly<Record<string, KeySlotSpec>> = {
  "openai.api-key": {
    role: "openai.api-key",
    envVar: "OPENAI_API_KEY",
    header: "authorization",
    prefix: "Bearer ",
  },
  "anthropic.api-key": {
    role: "anthropic.api-key",
    envVar: "ANTHROPIC_API_KEY",
    header: "x-api-key",
    prefix: "",
  },
  "llamaparse.api-key": {
    role: "llamaparse.api-key",
    envVar: "LLAMA_CLOUD_API_KEY",
    header: "authorization",
    prefix: "Bearer ",
  },
  "posthog.api-key": {
    role: "posthog.api-key",
    envVar: "POSTHOG_API_KEY",
    header: "authorization",
    prefix: "Bearer ",
  },
};

type SlotResolution =
  | { readonly state: "present"; readonly attach: (request: Request) => Request }
  | { readonly state: "absent" }
  | { readonly state: "expired" }
  | { readonly state: "unavailable" };

/**
 * Desktop `Credentials` Layer: resolves slots from explicit host overrides, Aperture gateway config,
 * user env vars, and firm `keys.json`. Attaches auth headers onto a cloned `Request` without ever
 * returning raw secrets to `@pe/host-core`.
 */
export function desktopCredentialsLayer(
  options: DesktopCredentialsOptions = {},
): Layer.Layer<Credentials> {
  return Layer.sync(Credentials, () => {
    const readEnv = () => options.env ?? process.env;
    const readStateRoot = options.stateRoot ?? hostState;
    const customSlots = options.slots;
    const readApertureOrigin =
      options.resolveApertureOrigin ??
      (async () => {
        const status = await apertureStatus();
        return "refused" in status ? null : status.gateway;
      });

    const resolveSlot = (slot: string): Effect.Effect<SlotResolution> =>
      Effect.gen(function* () {
        const explicit = customSlots?.[slot];
        if (explicit !== undefined) {
          if (explicit.expired) return { state: "expired" as const };
          return {
            state: "present" as const,
            attach: (request: Request) => {
              const headers = new Headers(request.headers);
              headers.set(explicit.header, explicit.value);
              return new Request(request, { headers });
            },
          };
        }

        if (slot === "aperture.gateway") {
          const origin = yield* Effect.tryPromise({
            try: () => readApertureOrigin(),
            catch: () => "unavailable" as const,
          }).pipe(Effect.result);
          if (origin._tag === "Failure") return { state: "unavailable" as const };
          if (!origin.success) return { state: "absent" as const };
          const gatewayOrigin = origin.success.replace(/\/$/, "");
          return {
            state: "present" as const,
            attach: (request: Request) => {
              const incoming = new URL(request.url);
              const rewritten = new URL(`${incoming.pathname}${incoming.search}`, gatewayOrigin);
              return new Request(rewritten.toString(), request);
            },
          };
        }

        const spec = KEY_SLOTS[slot];
        if (!spec) return { state: "absent" as const };

        const resolved = yield* Effect.try({
          try: () => resolveKey(readEnv()[spec.envVar], spec.role, readStateRoot()),
          catch: () => "unavailable" as const,
        }).pipe(Effect.result);
        if (resolved._tag === "Failure") return { state: "unavailable" as const };
        if ("refused" in resolved.success) {
          return resolved.success.refused === "keys-unreadable"
            ? { state: "unavailable" as const }
            : { state: "absent" as const };
        }
        const secret = resolved.success.value;
        return {
          state: "present" as const,
          attach: (request: Request) => {
            const headers = new Headers(request.headers);
            headers.set(spec.header, `${spec.prefix}${reveal(secret)}`);
            return new Request(request, { headers });
          },
        };
      });

    const authorize = Effect.fn("DesktopCredentials.authorize")(function* (
      slot: string,
      request: Request,
    ): Effect.fn.Return<Request, CredentialError> {
      const resolved = yield* resolveSlot(slot);
      if (resolved.state === "present") return resolved.attach(request);
      return yield* new CredentialError({ slot, code: resolved.state });
    });

    const status = Effect.fn("DesktopCredentials.status")(function* (
      slot: string,
    ): Effect.fn.Return<"present" | "absent" | "expired"> {
      const resolved = yield* resolveSlot(slot);
      return resolved.state === "present" || resolved.state === "expired"
        ? resolved.state
        : "absent";
    });

    return Credentials.of({ authorize, status });
  });
}
