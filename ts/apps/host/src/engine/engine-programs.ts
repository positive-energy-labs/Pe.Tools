import type { Lane } from "@pe/agent-contracts/pea-session";
import { read, updateState } from "@pe/host-contracts/kinds";
import { Effect, Semaphore } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { delimiter, dirname, join } from "node:path";
import type { z } from "zod";
import type { makeManagedCodex } from "./codex-setup.ts";
import {
  engineDiscovery,
  mergePath,
  ProgramNotFound,
  resolveEngineProgram,
} from "./engine-path.ts";
import type { programBinding, programBindingsKind } from "./inference-policy.ts";
import type { EngineInstallation } from "./lanes.ts";
import { programIdentity, type ProgramProbe } from "./program-probe.ts";

const engines = ["codex", "claude"] as const;
type Engine = Lane["engine"];
type Binding = z.infer<typeof programBinding>;
type Verified = NonNullable<Effect.Success<ReturnType<ProgramProbe["observe"]>>>;
type Observation = {
  binding: Binding;
  reading: EngineInstallation;
  verified?: Verified;
};
export type InstallCandidate = {
  name: Engine;
  discover: boolean;
  expected?: string;
  staged?: string;
  committed: (version: string) => void;
};
type Scan = {
  name: Engine;
  generation: number;
  saved: Binding | undefined;
  observed: Observation;
  staged?: Verified;
  searched: string;
  choosing: boolean;
};

export const enginePrograms = Effect.fn("EnginePrograms.make")(function* (
  state: string,
  baseDir: string,
  bindings: ReturnType<typeof programBindingsKind.in>,
  managed: Effect.Success<ReturnType<typeof makeManagedCodex>>,
  probe: ProgramProbe,
  programEnv: NodeJS.ProcessEnv,
) {
  const children = yield* ChildProcessSpawner.ChildProcessSpawner;
  const discoverPath = engineDiscovery(state).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, children),
  );
  const pathProbes = yield* Semaphore.make(4);
  const unresolved = (name: Engine) => join(baseDir, "unresolved-programs", name + ".exe");
  const initial = (name: Engine): Observation => ({
    binding: { source: "discovered", path: unresolved(name) },
    reading: { state: "checking" },
  });
  const applied = { codex: initial("codex"), claude: initial("claude") };
  const generation = { codex: 0, claude: 0 };
  const installing = new Set<Engine>();
  const saved = () => {
    const result = read(bindings);
    return result.kind === "unavailable" ? undefined : result.kind === "ok" ? result.value : {};
  };
  const observe = Effect.fn("EnginePrograms.observe")(function* (
    name: Engine,
    choice: Binding | undefined,
    path: string,
    install?: InstallCandidate,
  ) {
    const env = { ...programEnv, PATH: path };
    const check = (candidate: string) => probe.observe(name, candidate, env);
    const staged = install?.staged
      ? yield* check(join(install.staged, "bin", "codex.exe"))
      : undefined;
    let binding = choice ?? { source: "discovered" as const, path: unresolved(name) };
    let verified: Verified | undefined;
    if (choice?.source === "chosen") {
      verified =
        choice.path === managed.binary && install?.staged ? staged : yield* check(choice.path);
    } else {
      if (name === "codex") {
        if (install?.staged) verified = staged;
        else if (yield* managed.ensureActive(true)) verified = yield* check(managed.binary);
        if (verified) binding = { source: "discovered", path: managed.binary };
      }
      if (!verified) {
        const match = yield* resolveEngineProgram(name, env, (path) =>
          pathProbes.withPermit(check(path)),
        );
        verified = match?.reading;
        binding = { source: "discovered", path: match?.path ?? unresolved(name) };
      }
    }
    return {
      staged,
      observed: {
        binding,
        verified,
        reading: verified
          ? { state: "installed", version: verified.version }
          : { state: "missing" },
      } satisfies Observation,
    };
  });
  const scan = Effect.fn("EnginePrograms.scan")(function* (options?: {
    startupPath?: string;
    install?: InstallCandidate;
    choose?: { name: Engine; path: string };
  }) {
    const target = options?.install?.name ?? options?.choose?.name;
    const selected = engines
      .filter((name) => (target ? name === target : !installing.has(name)))
      .map((name) => ({ name, generation: generation[name] }));
    if (!selected.length) return [];
    const bindings = saved();
    if (!bindings) return [];
    const path = options?.startupPath ?? (yield* discoverPath);
    return yield* Effect.forEach(
      selected,
      ({ name, generation }) => {
        const choice = options?.choose
          ? options.choose.path
            ? { source: "chosen" as const, path: options.choose.path }
            : undefined
          : options?.install?.discover
            ? undefined
            : bindings[name];
        return observe(name, choice, path, options?.install).pipe(
          Effect.map(
            ({ staged, observed }): Scan => ({
              name,
              generation,
              saved: bindings[name],
              staged,
              choosing: options?.choose !== undefined,
              observed,
              searched: mergePath(name === "codex" ? dirname(managed.binary) : undefined, path)
                .split(delimiter)
                .join(", "),
            }),
          ),
        );
      },
      { concurrency: 2 },
    );
  });
  const sameFile = (file: Verified) =>
    Effect.promise(async () => (await programIdentity(file.file))?.stamp === file.stamp).pipe(
      Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(false) }),
    );
  const accept = Effect.fn("EnginePrograms.accept")(function* (
    candidates: readonly Scan[],
    install?: InstallCandidate,
  ) {
    const current = saved();
    const next = { ...applied };
    const accepted = yield* Effect.forEach(
      candidates,
      (candidate) =>
        Effect.gen(function* () {
          const { name, observed, staged, searched } = candidate;
          if (
            !current ||
            generation[name] !== candidate.generation ||
            (installing.has(name) && install?.name !== name) ||
            (!candidate.choosing &&
              JSON.stringify(current[name]) !== JSON.stringify(candidate.saved))
          )
            return;
          const verified = observed.verified && (yield* sameFile(observed.verified));
          if (
            install &&
            (!verified ||
              (install.expected && observed.verified?.version !== install.expected) ||
              (install.staged &&
                (!staged || staged.version !== install.expected || !(yield* sameFile(staged)))))
          )
            return yield* new ProgramNotFound({ searched });
          next[name] = verified
            ? observed
            : { binding: observed.binding, reading: { state: "missing" } };
          return name;
        }),
      { concurrency: 2 },
    );
    return { next, accepted: accepted.filter((name) => name !== undefined) };
  });
  const activate = Effect.fn("EnginePrograms.activate")(function* (
    install: InstallCandidate,
    observation: Observation,
  ) {
    if (!install.staged) return;
    yield* managed.activate(install.staged, true);
    if (!observation.verified || observation.binding.path !== managed.binary) return;
    observation.verified = { ...observation.verified, file: managed.binary };
  });
  return {
    scan,
    accept,
    activate,
    applied,
    isInstalling: (name: Engine) => installing.has(name),
    setInstalling: (name: Engine, active: boolean) => {
      generation[name]++;
      if (active) installing.add(name);
      else installing.delete(name);
    },
    publish: (next: typeof applied, names: readonly Engine[]) => {
      if (!names.length) return;
      updateState(bindings, (current) => {
        const patch = Object.fromEntries(names.map((name) => [name, next[name].binding]));
        const updated = { ...current, ...patch };
        return JSON.stringify(current) === JSON.stringify(updated) ? current : updated;
      });
      for (const name of names) applied[name] = next[name];
    },
    checkApplied: Effect.fn("EnginePrograms.checkApplied")(function* () {
      const candidates = engines
        .filter((name) => !installing.has(name))
        .map((name) => ({ name, observation: applied[name], generation: generation[name] }));
      const gone = yield* Effect.forEach(
        candidates,
        ({ observation }) =>
          observation.verified
            ? sameFile(observation.verified).pipe(Effect.map((same) => !same))
            : Effect.succeed(false),
        { concurrency: 2 },
      );
      let changed = false;
      for (const [index, { name, observation, generation: started }] of candidates.entries()) {
        if (!gone[index] || generation[name] !== started || applied[name] !== observation) continue;
        applied[name] = { binding: observation.binding, reading: { state: "missing" } };
        changed = true;
      }
      return changed;
    }),
  };
});
