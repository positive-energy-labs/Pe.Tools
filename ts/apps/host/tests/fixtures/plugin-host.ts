import type { T3PluginHost } from "../../src/plugin.ts";

export function testPluginHost(overrides: Partial<T3PluginHost> = {}): T3PluginHost {
  return {
    registerHttpHandler: () => {},
    registerWsUpgrade: () => {},
    authenticateRequest: async () => ({ kind: "authenticated", role: "owner" }),
    registerMcpServer: () => {},
    registerAgent: () => {},
    resolveMcpSession: async () => undefined,
    onRunLifecycle: () => {},
    hasLiveRun: () => false,
    issueDesktopSession: async () => undefined,
    onListening: () => {},
    onShutdown: () => {},
    requestShutdown: () => {},
    providerInstances: { read: async () => ({}), apply: async () => ({}) },
    threads: {
      read: async () => [],
      run: async () => {
        throw Error("This test host has no Pea.");
      },
    },
    ...overrides,
  } satisfies T3PluginHost;
}
