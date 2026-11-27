import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Effect, Schedule } from "effect";
import { stateRoot, stateTree } from "../../packages/host-contracts/src/service-identity.ts";
import { connectT3 } from "../../apps/host/src/engine/rpc.ts";
import { startSidecar } from "../../apps/host/src/engine/sidecar.ts";
import { ThreadView } from "../../apps/host/src/engine/view.ts";
import {
  fixtureModel,
  fixtureProvider,
} from "../../apps/host/tests/fixtures/t3-engine/provider.ts";

export async function seedT3Sessions(
  home: string,
  sessions: readonly { id: string; title: string; prompt?: string }[],
) {
  const machine = stateTree(stateRoot("dev", home, home));
  const provider = await fixtureProvider(home);
  const views = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sidecar = yield* startSidecar(join(machine.state, "t3"), provider.env);
        const rpc = yield* connectT3(sidecar);
        yield* rpc.settings.updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: fixtureModel.instanceId,
            instance: {
              driver: "codex",
              displayName: "Pea journey fixture",
              config: { binaryPath: provider.binaryPath },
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
        const configured = yield* rpc["projects.mutate"]({
          type: "project.update",
          commandId: randomUUID(),
          projectId: project.id,
          defaultModelSelection: fixtureModel,
        });
        if (configured.defaultModelSelection?.instanceId !== fixtureModel.instanceId)
          throw new Error("T3 did not save the journey fixture's default model");
        return yield* Effect.forEach(sessions, ({ id, title, prompt }) =>
          Effect.gen(function* () {
            const launched = yield* rpc["orchestration.launchThread"]({
              commandId: randomUUID(),
              threadId: id,
              projectId: project.id,
              title,
              generateTitle: false,
              modelSelection: fixtureModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              ...(prompt ? { initialMessage: { text: prompt, attachments: [] } } : {}),
            });
            if (!prompt) return new ThreadView(launched.projection).snapshot();
            return yield* rpc["orchestration.getThreadProjection"]({ threadId: id }).pipe(
              Effect.map((projection) => new ThreadView(projection).snapshot()),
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
  return { views, providerEnv: provider.env };
}
