import {
  AuthorityDb,
  ContentStore,
  HomesService,
  RunRegistry,
  type RequestIdentityValue,
} from "@pe/host-core";
import { Context, Exit, Layer, Scope } from "effect";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  bindT3ProviderInstances,
  refreshApertureOnStart,
  saveApertureGateway,
  type T3McpServers,
  type T3ProviderInstances,
} from "../src/aperture-gateway.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import type { HomesServices } from "../src/home-apply.ts";
import { settle } from "./effect-test.ts";

const humanIdentity: RequestIdentityValue = {
  requestId: "aperture-gateway-test",
  caller: { kind: "human", via: "local" },
  readOnly: false,
};

const gateway = "https://aperture.example.test";
const hash = createHash("sha256").update(gateway).digest("hex").slice(0, 10);
const claudeId = `aperture-messages-${hash}`;
const codexId = `aperture-responses-${hash}`;

const gatewayPayload = {
  data: [
    {
      id: "claude-opus-5-5",
      supported_endpoints: ["/v1/messages"],
      metadata: { locked: false, provider: { requires_client_auth: false } },
    },
    {
      id: "gpt-6.2-sol",
      supported_endpoints: ["/v1/responses"],
      metadata: { locked: false, provider: { requires_client_auth: false } },
    },
    {
      id: "claude-locked-old",
      supported_endpoints: ["/v1/messages"],
      metadata: { locked: true, provider: { requires_client_auth: false } },
    },
  ],
};

const fakeFetch = (async () =>
  new Response(JSON.stringify(gatewayPayload), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

describe("aperture gateway hiddenModels and MCP manager", () => {
  let scope: Scope.Closeable;
  let services: Context.Context<HomesServices>;

  beforeAll(async () => {
    scope = Scope.makeUnsafe();
    const full = await settle(
      Layer.buildWithScope(desktopHostLayer(resolveDesktopHostConfig()), scope),
    );
    services = Context.make(HomesService, Context.get(full, HomesService)).pipe(
      Context.add(ContentStore, Context.get(full, ContentStore)),
      Context.add(AuthorityDb, Context.get(full, AuthorityDb)),
      Context.add(RunRegistry, Context.get(full, RunRegistry)),
    );
  });

  afterAll(async () => {
    await settle(Scope.close(scope, Exit.void));
  });

  test("saveApertureGateway strips MCP launch args, syncs hiddenModels, and upserts/removes MCP manager entry", async () => {
    const state: Record<string, unknown> = {
      [claudeId]: {
        driver: "claudeAgent",
        displayName: "Aperture Claude",
        config: {
          customModels: ["claude-opus-5-5"],
          launchArgs: `--mcp-config '{"mcpServers":{"aperture":{"type":"http","url":"${gateway}/v1/mcp"}}}'`,
        },
      },
      "custom-user-claude": { driver: "claudeAgent" },
    };
    const hiddenCalls: Readonly<Record<string, ReadonlyArray<string>>>[] = [];
    const mcpUpserts: Array<{ name: string; config: unknown }> = [];
    const mcpRemovals: string[] = [];

    const seam: T3ProviderInstances = {
      read: async () => ({ ...state }),
      apply: async (mutations) => {
        for (const mutation of mutations as Array<
          | { operation: "upsert"; instanceId: string; instance: unknown }
          | { operation: "remove"; instanceId: string }
        >) {
          if (mutation.operation === "upsert") state[mutation.instanceId] = mutation.instance;
          else delete state[mutation.instanceId];
        }
        return { ...state };
      },
      listKnownModels: async () => ({
        [claudeId]: ["claude-opus-5-5", "claude-sonnet-4-6", "claude-haiku-4-5"],
        [codexId]: ["gpt-6.2-sol", "gpt-5.4-mini"],
        "custom-user-claude": ["claude-sonnet-4-6"],
      }),
      setHiddenModels: async (hidden) => {
        hiddenCalls.push(hidden);
      },
    };
    const mcp: T3McpServers = {
      upsert: async (name, config) => {
        mcpUpserts.push({ name, config });
      },
      remove: async (name) => {
        mcpRemovals.push(name);
      },
    };

    const homeRoot = mkdtempSync(join(tmpdir(), "pe-aperture-home-"));
    const unbind = bindT3ProviderInstances(seam, mcp, homeRoot);
    try {
      const saved = await saveApertureGateway({ gateway }, services, humanIdentity, fakeFetch);
      expect("refused" in saved).toBe(false);

      const claude = state[claudeId] as { config: Record<string, unknown> };
      const codex = state[codexId] as { config: Record<string, unknown> };
      expect(claude.config.launchArgs).toBeUndefined();
      expect(String(claude.config.homePath)).toContain("claude");
      expect(String(codex.config.homePath)).toContain("codex");
      expect(String(codex.config.launchArgs)).not.toContain("mcp_servers.aperture.url");
      expect(String(codex.config.launchArgs)).toContain("model_providers.aperture.base_url");
      expect(String(codex.config.launchArgs)).toContain(
        "model_providers.aperture.requires_openai_auth=false",
      );

      expect(hiddenCalls).toEqual([
        {
          [claudeId]: ["claude-sonnet-4-6", "claude-haiku-4-5"],
          [codexId]: ["gpt-5.4-mini"],
        },
      ]);
      expect(mcpUpserts).toEqual([
        {
          name: "aperture",
          config: { transport: { type: "http", url: `${gateway}/v1/mcp` }, enabled: true },
        },
      ]);

      const cleared = await saveApertureGateway(
        { gateway: null },
        services,
        humanIdentity,
        fakeFetch,
      );
      expect("refused" in cleared).toBe(false);
      expect(state[claudeId]).toBeUndefined();
      expect(state[codexId]).toBeUndefined();
      expect(state["custom-user-claude"]).toBeDefined();
      expect(mcpRemovals).toEqual(["aperture"]);
    } finally {
      unbind();
      rmSync(homeRoot, { recursive: true, force: true });
    }
  });

  test("refreshApertureOnStart removes aperture MCP when gateway is off", async () => {
    const mcpRemovals: string[] = [];
    const seam: T3ProviderInstances = {
      read: async () => ({}),
      apply: async () => ({}),
    };
    const mcp: T3McpServers = {
      upsert: async () => {},
      remove: async (name) => {
        mcpRemovals.push(name);
      },
    };
    const unbind = bindT3ProviderInstances(seam, mcp);
    try {
      await refreshApertureOnStart(() => {});
      expect(mcpRemovals).toEqual(["aperture"]);
    } finally {
      unbind();
    }
  });

  const maintainSeam = (
    instances: Record<string, unknown>,
    maintain: NonNullable<T3ProviderInstances["maintain"]>,
  ): T3ProviderInstances => ({
    read: async () => instances,
    apply: async () => instances,
    maintain,
  });

  test("antigravity is maintained on start even when Aperture is off", async () => {
    const calls: string[] = [];
    const seam = maintainSeam({}, async ({ instanceId, release }) => {
      calls.push(`${instanceId}@${release}`);
      return { status: "current" };
    });
    const unbind = bindT3ProviderInstances(seam);
    try {
      await refreshApertureOnStart(() => {}, "1.2.3");
      expect(calls).toEqual(["antigravity@1.2.3"]);
    } finally {
      unbind();
    }
  });

  test("antigravity maintenance is skipped when disabled or when no release is known", async () => {
    const calls: string[] = [];
    const maintain = async ({ instanceId }: { instanceId: string }) => {
      calls.push(instanceId);
      return { status: "current" as const };
    };
    const disabled = bindT3ProviderInstances(
      maintainSeam({ antigravity: { driver: "antigravity", enabled: false } }, maintain),
    );
    try {
      await refreshApertureOnStart(() => {}, "1.2.3");
    } finally {
      disabled();
    }
    const unreleased = bindT3ProviderInstances(maintainSeam({}, maintain));
    try {
      await refreshApertureOnStart(() => {});
    } finally {
      unreleased();
    }
    expect(calls).toEqual([]);
  });

  test("a blocked maintenance result stops at once and is logged once", async () => {
    let calls = 0;
    const lines: string[] = [];
    const seam = maintainSeam({}, async () => {
      calls++;
      return { status: "blocked", detail: "policy forbids PowerShell" };
    });
    const unbind = bindT3ProviderInstances(seam);
    try {
      await refreshApertureOnStart((line) => lines.push(line), "1.2.3");
      expect(calls).toBe(1);
      expect(lines.filter((line) => line.includes("blocked"))).toEqual([
        "aperture: antigravity blocked: policy forbids PowerShell",
      ]);
    } finally {
      unbind();
    }
  });
});
