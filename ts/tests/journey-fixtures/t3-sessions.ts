import { randomUUID } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Effect, Schedule } from "effect";
import { stateRoot, stateTree } from "../../packages/host-contracts/src/service-identity.ts";
import { connectT3 } from "../../apps/host/src/engine/rpc.ts";
import { startSidecar } from "../../apps/host/src/engine/sidecar.ts";
import { defaultLaneKind } from "../../apps/host/src/engine/production.ts";
import { programBindingsKind } from "../../apps/host/src/engine/inference-policy.ts";
import { updateState } from "../../packages/host-contracts/src/kinds.ts";
import { ThreadView } from "../../apps/host/src/engine/view.ts";
import {
  fixtureChoice,
  fixtureModel,
  fixtureLanes,
  fixtureProvider,
} from "../../apps/host/tests/fixtures/t3-engine/provider.ts";

export const retiredFixtureThread = "cac00000-0000-4000-8000-000000000004";

export async function seedT3Sessions(
  home: string,
  sessions: readonly { id: string; title: string; prompt?: string; retired?: boolean }[],
) {
  const machine = stateTree(stateRoot("dev", home, home));
  const provider = await fixtureProvider(home, "codex");
  updateState(programBindingsKind.in(machine), (bindings) => ({
    ...bindings,
    codex: { source: "chosen" as const, path: provider.binaryPath },
  }));
  const providerEnv = {
    ...provider.env,
    PE_TEST_CODEX_PRODUCT_HOME: home,
    PATH: [dirname(provider.binaryPath), process.env.PATH].join(delimiter),
  };
  if (sessions.some(({ retired }) => retired)) {
    const fixtureScript = providerEnv.PE_TEST_CODEX_SCRIPT;
    const modules = pathToFileURL(
      join(dirname(fixtureScript), "../../../node_modules/@modelcontextprotocol/client/dist/"),
    ).href.replace(/\/$/, "");
    const instrumented = (await readFile(fixtureScript, "utf8"))
      .replace('"@modelcontextprotocol/client"', JSON.stringify(`${modules}/index.mjs`))
      .replace('"@modelcontextprotocol/client/stdio"', JSON.stringify(`${modules}/stdio.mjs`))
      .replace(
        '    case "account/read":',
        `    case "account/read":
      if (existsSync(join(process.env.PE_TEST_CODEX_ROOT, "slow-provider-probe")))
        await delay(6500);`,
      );
    const script = join(home, "fixture-codex-review.mjs");
    await writeFile(
      script,
      `import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
${instrumented}`,
    );
    providerEnv.PE_TEST_CODEX_SCRIPT = script;
  }
  const views = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sidecar = yield* startSidecar(join(machine.state, "t3"), providerEnv);
        const rpc = yield* connectT3(sidecar);
        if (sessions.some(({ retired }) => retired)) {
          yield* rpc.settings.updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: "codex",
              instance: {
                driver: "codex",
                config: { binaryPath: provider.binaryPath, setupMode: "existing" },
              },
            },
          });
        }
        yield* rpc.settings.updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: fixtureModel.instanceId,
            instance: {
              driver: "codex",
              displayName: "Pea journey fixture",
              config: { binaryPath: provider.binaryPath, setupMode: "existing" },
            },
          },
        });
        yield* rpc.settings.updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: fixtureLanes[1].instanceId,
            instance: {
              driver: "claudeAgent",
              enabled: true,
              config: { binaryPath: join(home, "uninstalled", "claude") },
            },
          },
        });
        const project = yield* rpc["projects.mutate"]({
          type: "project.create",
          commandId: randomUUID(),
          projectId: randomUUID(),
          title: "Pea",
          workspaceRoot: machine.agent,
          createWorkspaceRootIfMissing: true,
        });
        yield* Effect.sync(() => updateState(defaultLaneKind.in(machine), () => fixtureChoice));
        return yield* Effect.forEach(sessions, ({ id, title, prompt, retired }) =>
          Effect.gen(function* () {
            const launched = yield* rpc["orchestration.launchThread"]({
              commandId: randomUUID(),
              threadId: id,
              projectId: project.id,
              title,
              generateTitle: false,
              modelSelection: retired ? { ...fixtureModel, instanceId: "codex" } : fixtureModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              ...(prompt ? { initialMessage: { text: prompt, attachments: [] } } : {}),
            });
            if (!prompt)
              return new ThreadView(launched.projection).snapshot(
                sidecar.environment,
                undefined,
                retired ? undefined : { kind: "live", ...fixtureLanes[0].lane },
              );
            return yield* rpc["orchestration.getThreadProjection"]({ threadId: id }).pipe(
              Effect.map((projection) =>
                new ThreadView(projection).snapshot(sidecar.environment, undefined, {
                  kind: "live",
                  ...fixtureLanes[0].lane,
                }),
              ),
              Effect.repeat({
                schedule: Schedule.spaced("250 millis"),
                until: (view) =>
                  view.runs.some(({ phase }) =>
                    ["completed", "failed", "interrupted"].includes(phase),
                  ),
              }),
              Effect.timeout("45 seconds"),
            );
          }),
        );
      }),
    ),
  );
  return { views, providerEnv };
}
