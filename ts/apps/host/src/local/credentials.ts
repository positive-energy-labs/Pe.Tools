import { apertureGatewaySchema } from "@pe/host-contracts/aperture";
import { reveal } from "@pe/host-contracts/credential-read";
import { resolveKey, type keyRoles } from "@pe/host-contracts/node/shared-keys";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { CredentialError, Credentials, type HostLane } from "@pe/host-core";
import { readTier } from "@pe/host-internal/settings-files";
import { analyticsConfig, type AnalyticsConfig } from "@pe/runtime/analytics";
import { Effect, Layer, Option } from "effect";
import { DesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";

export interface DesktopCredentialsOptions {
  /** Desktop host config supplying `stateTree` and `lane` when not overridden explicitly. */
  readonly config?: Pick<DesktopHostConfigValue, "stateTree" | "lane">;
  /** Machine state root for resolving firm `keys.json`. */
  readonly stateRoot?: () => StateRoot;
  /** Environment map to read user API keys from (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Runtime lane for PostHog analytics config lookup. */
  readonly lane?: HostLane;
  /** Override PostHog analytics config reader (defaults to `analyticsConfig(lane)`). */
  readonly readAnalyticsConfig?: () => AnalyticsConfig | null;
  /** Override saved Aperture gateway origin reader (defaults to local `Settings/aperture.json` tiers, zero network I/O). */
  readonly readApertureGateway?: () => string | null;
}

type SharedKeyRole = (typeof keyRoles)[number];

const SHARED_KEY_HEADERS: Readonly<
  Record<
    SharedKeyRole,
    { readonly envVar: string; readonly header: string; readonly prefix: string }
  >
> = {
  "openai.api-key": { envVar: "OPENAI_API_KEY", header: "authorization", prefix: "Bearer " },
  "anthropic.api-key": { envVar: "ANTHROPIC_API_KEY", header: "x-api-key", prefix: "" },
  "llamaparse.api-key": {
    envVar: "LLAMA_CLOUD_API_KEY",
    header: "authorization",
    prefix: "Bearer ",
  },
};

function isSharedKeyRole(slot: string): slot is SharedKeyRole {
  return Object.hasOwn(SHARED_KEY_HEADERS, slot);
}

/** Local config-only read of the saved Aperture gateway origin (never fires a live network probe). */
function readSavedApertureGateway(): string | null {
  const parseOrigin = (value: unknown): string | null => {
    const parsed = apertureGatewaySchema.safeParse(value);
    return parsed.success ? parsed.data.replace(/\/$/, "") : null;
  };
  const readTierValue = (tier: "user" | "firm"): unknown => {
    const json = readTier(tier, "aperture", null).json;
    return json && typeof json === "object" && "gateway" in json ? json.gateway : undefined;
  };
  const userValue = readTierValue("user");
  if (userValue === false) return null;
  if (userValue !== undefined && userValue !== null) return parseOrigin(userValue);
  const firmValue = readTierValue("firm");
  if (firmValue !== undefined && firmValue !== null && firmValue !== false) {
    return parseOrigin(firmValue);
  }
  return null;
}

type SlotResolution =
  | { readonly state: "present"; readonly attach: (request: Request) => Request }
  | { readonly state: "absent" }
  | { readonly state: "unavailable" };

/**
 * Desktop `Credentials` Layer wrapping the real credential owners:
 * - `resolveKey` (`@pe/host-contracts/node/shared-keys`) for `openai.api-key`, `anthropic.api-key`, `llamaparse.api-key`
 * - `analyticsConfig` (`@pe/runtime/analytics`) for `posthog.api-key`
 * - local `Settings/aperture.json` tier config (`readTier`) for `aperture` / `aperture.gateway` (zero network probes)
 * Attaches auth headers onto a cloned `Request` without ever returning raw secrets to `@pe/host-core`.
 */
export function desktopCredentialsLayer(
  options: DesktopCredentialsOptions = {},
): Layer.Layer<Credentials> {
  return Layer.effect(
    Credentials,
    Effect.gen(function* () {
      const contextConfig = Option.getOrUndefined(yield* Effect.serviceOption(DesktopHostConfig));
      const readEnv = () => options.env ?? process.env;
      const readStateRoot =
        options.stateRoot ?? options.config?.stateTree ?? contextConfig?.stateTree;
      const resolvedLane = options.lane ?? options.config?.lane ?? contextConfig?.lane;
      const readAnalytics =
        options.readAnalyticsConfig ??
        (() => (resolvedLane ? analyticsConfig(resolvedLane) : null));
      const readAperture = options.readApertureGateway ?? readSavedApertureGateway;

      const resolveSlot = (slot: string): Effect.Effect<SlotResolution> =>
        Effect.sync((): SlotResolution => {
          if (slot === "aperture" || slot === "aperture.gateway") {
            try {
              const origin = readAperture();
              if (!origin) return { state: "absent" };
              const gatewayOrigin = origin.replace(/\/$/, "");
              return {
                state: "present",
                attach: (request: Request) => {
                  const incoming = new URL(request.url);
                  const rewritten = new URL(
                    `${incoming.pathname}${incoming.search}`,
                    gatewayOrigin,
                  );
                  return new Request(rewritten.toString(), request);
                },
              };
            } catch {
              return { state: "unavailable" };
            }
          }

          if (slot === "posthog.api-key") {
            try {
              const cfg = readAnalytics();
              if (!cfg) return { state: "absent" };
              const secret = cfg.apiKey;
              return {
                state: "present",
                attach: (request: Request) => {
                  const headers = new Headers(request.headers);
                  headers.set("authorization", `Bearer ${reveal(secret)}`);
                  return new Request(request, { headers });
                },
              };
            } catch {
              return { state: "unavailable" };
            }
          }

          if (!isSharedKeyRole(slot)) return { state: "absent" };
          if (!readStateRoot) return { state: "unavailable" };
          const spec = SHARED_KEY_HEADERS[slot];
          try {
            const resolved = resolveKey(readEnv()[spec.envVar], slot, readStateRoot());
            if ("refused" in resolved) {
              return {
                state: resolved.refused === "keys-unreadable" ? "unavailable" : "absent",
              };
            }
            const secret = resolved.value;
            return {
              state: "present",
              attach: (request: Request) => {
                const headers = new Headers(request.headers);
                headers.set(spec.header, `${spec.prefix}${reveal(secret)}`);
                return new Request(request, { headers });
              },
            };
          } catch {
            return { state: "unavailable" };
          }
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
        return resolved.state === "present" ? "present" : "absent";
      });

      return Credentials.of({ authorize, status });
    }),
  );
}
