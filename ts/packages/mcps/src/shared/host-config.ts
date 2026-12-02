import { readCredential, reveal } from "@pe/host-contracts/credential-read";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
  scriptingWorkspaceIdentity,
} from "@pe/host-contracts/contracts";
import { discoverServiceSync, normalizeSourceRoot } from "@pe/host-contracts/pe-service";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import {
  checkoutRootFrom,
  hostContextTokenPath,
  productRoot,
  runtimeOwnerRejection,
} from "@pe/host-contracts/service-identity";
import { firstNonBlank } from "./cli-values.ts";
import { PE_AGENT_SHELL_VARIABLE } from "@pe/runtime/context";
import { exchangeT3Context, T3_THREAD_VARIABLE, t3ExchangeCredential } from "../t3-context.ts";

export { resolveLaneAndRoot } from "@pe/runtime/runtime-owner";
import { resolveLaneAndRoot, runtimeRoot } from "@pe/runtime/runtime-owner";

/**
 * A non-URL `--host` value is a lane token: `installed`, `dev` (this location's worktree), or a
 * path inside the same checkout. Returns undefined when the token is a URL.
 */
function laneTokenBaseUrl(token: string): string | null | undefined {
  if (/^https?:\/\//i.test(token)) return undefined;
  const expected = resolveLaneAndRoot();
  if (token.toLowerCase() === "installed") {
    if (expected.lane !== "installed")
      throw Error("A checkout CLI cannot execute against the installed host.");
    return discoverOwnHost(expected);
  }
  const root =
    token.toLowerCase() === "dev"
      ? resolveLaneAndRoot().sourceRoot
      : isAbsolute(token)
        ? checkoutRootFrom(token)
        : null;
  if (!root) {
    throw new Error(
      token.toLowerCase() === "dev"
        ? "host token 'dev': no Pe.Tools checkout at or above the current location."
        : `host token '${token}' is neither a URL, 'installed', 'dev', nor a path inside a Pe.Tools checkout.`,
    );
  }
  const rejection = runtimeOwnerRejection(expected, {
    lane: "dev",
    sourceRoot: root,
    serviceName: expected.serviceName,
  });
  if (rejection) throw Error(rejection);
  return discoverOwnHost(expected);
}

function discoverOwnHost(expected: ReturnType<typeof resolveLaneAndRoot>): string | null {
  const live = discoverServiceSync(productRoot(expected), expected.serviceName);
  if (!live) return null;
  if (
    expected.lane === "installed" &&
    (!live.executablePath ||
      normalizeSourceRoot(live.executablePath) !==
        normalizeSourceRoot(
          join(expected.installedRoot!, productInstallLayout["VersionedApp:host"]),
        ))
  )
    throw Error("Installed host receipt has no verified canonical executable location.");
  const rejection = runtimeOwnerRejection(expected, {
    ...live,
    installedRoot: expected.lane === "installed" ? expected.installedRoot : null,
    serviceName: expected.serviceName,
  });
  if (rejection) throw Error(rejection);
  return `http://127.0.0.1:${live.port}`;
}

/**
 * Discover only this runtime's live service receipt. Explicit selectors must name that same
 * owner and address. A missing receipt returns null; an unverifiable selector refuses execution.
 */
export function discoverHostBaseUrl(value?: string): string | null {
  const explicit = firstNonBlank(value, process.env[hostProcessIdentity.hostBaseUrlVariable]);
  if (explicit) {
    const fromToken = laneTokenBaseUrl(explicit);
    if (fromToken !== undefined) return fromToken;
    const own = discoverOwnHost(resolveLaneAndRoot());
    if (!own || explicit.replace(/\/+$/, "") !== own)
      throw Error(`Host URL '${explicit}' is not this runtime's verified service address.`);
    return own;
  }
  return discoverOwnHost(resolveLaneAndRoot());
}

/** Strict form for call time: like {@link discoverHostBaseUrl}, but a missing dev host is an error. */
export function resolveHostBaseUrl(value?: string): string {
  const discovered = discoverHostBaseUrl(value);
  if (discovered) return discovered;
  const { sourceRoot, lane } = resolveLaneAndRoot();
  throw new Error(
    `No running ${lane} host for this runtime${sourceRoot ? ` (${sourceRoot})` : ""}. Start its matching host before execution.`,
  );
}

/**
 * `pea mcp`'s host, checked at spawn: a URL only (lane tokens and paths are the operator CLI's way
 * to pick a checkout), verified against this runtime's receipt before the server starts, so a
 * mismatch fails once in the host log instead of on every tool call inside Pea's chat.
 */
export function verifyMcpHost(value: string | undefined): string {
  if (value?.trim() && !/^https?:\/\//i.test(value.trim()))
    throw Error(
      `pea mcp --host takes the host URL only; '${value.trim()}' is a lane token or path, which only the operator CLI resolves.`,
    );
  try {
    return resolveHostBaseUrl(value);
  } catch (error) {
    const cwdRoot = checkoutRootFrom(process.cwd());
    const moduleRoot = checkoutRootFrom(import.meta.dirname);
    const differ =
      cwdRoot && moduleRoot && normalizeSourceRoot(cwdRoot) !== normalizeSourceRoot(moduleRoot);
    throw Error(
      `pea mcp cannot start: ${error instanceof Error ? error.message : String(error)}${differ ? ` The cwd checkout is ${cwdRoot}; this module's checkout is ${moduleRoot}.` : ""}`,
    );
  }
}

export function resolveWorkspaceKey(value?: string): string {
  return firstNonBlank(value) ?? scriptingWorkspaceIdentity.defaultWorkspaceKey;
}

/**
 * Pea agent shells need their own run context. An operator terminal can adopt its host's human token.
 */
export async function adoptTerminalContext() {
  if (process.env[PE_AGENT_SHELL_VARIABLE] !== undefined) {
    delete process.env[HOST_CONTEXT_VARIABLE];
    const thread = process.env[T3_THREAD_VARIABLE]?.trim();
    const credential = t3ExchangeCredential();
    if (!thread || !credential)
      throw Error("This T3 shell has no run binding credential. Use Pea's MCP tools.");
    const base = resolveHostBaseUrl();
    const context = await exchangeT3Context(
      base,
      { kind: "shell", thread },
      credential,
      AbortSignal.timeout(5_000),
    );
    process.env[HOST_CONTEXT_VARIABLE] = reveal(context);
    return;
  }
  if (process.env[HOST_CONTEXT_VARIABLE]) return;
  try {
    const token = readCredential(
      "caller:terminal",
      () =>
        readFileSync(
          hostContextTokenPath(runtimeRoot(), resolveLaneAndRoot().serviceName),
          "utf8",
        ).trim() || undefined,
    );
    if (token) process.env[HOST_CONTEXT_VARIABLE] = reveal(token);
  } catch (error) {
    console.warn("ts/packages/mcps/src/shared/host-config.ts: fallback after failure", error);
    // No host has written a token for this runtime: reads only.
  }
}
