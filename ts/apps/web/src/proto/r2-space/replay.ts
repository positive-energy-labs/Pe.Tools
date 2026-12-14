import { useEffect, useState, useSyncExternalStore } from "react";
import {
  artifactId,
  clash,
  from,
  openWorld,
  readHealth,
  Stale,
  to,
  type World,
  type Option,
  type Point,
  type Segments,
} from "./engine-client";
import { fixtureWorld } from "./fixture";
import { decode, type Recipe } from "./recipe";

type Trial = { path: Point[]; segments: Segments; status: string };
type Steering = { point: Point; start: number; generation: number };
type State = {
  options: Option[];
  index: number;
  custom: Option | null;
  trial: Trial | null;
  revision: number;
  via: Point | null;
  pending: Point | null;
  frozen: string | null;
  busy: boolean;
  expired?: boolean;
  solveMs?: number;
  steerMs?: number;
  decoded?: number;
  replyMs?: number;
  paintMs?: number;
  invalidated?: number;
};
const initial: State = {
  options: [],
  index: 0,
  custom: null,
  trial: null,
  revision: 1,
  via: null,
  pending: null,
  frozen: null,
  busy: false,
};

// One owner serializes pointer input. Selecting, replacing or invalidating the world retires all prior publications.
export class Replay {
  private state = initial;
  private listeners = new Set<() => void>();
  private token: string | null = null;
  private generation = 0;
  private running: Promise<void> | null = null;
  private queued: Steering | null = null;
  private closed = false;
  constructor(readonly world: World) {}
  read = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(patch: Partial<State>) {
    if (this.closed) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }
  private retire() {
    this.queued = null;
    return ++this.generation;
  }
  close() {
    this.closed = true;
    this.retire();
    this.world.close();
  }
  freeze = (error: unknown) => {
    this.retire();
    this.publish({
      busy: false,
      pending: null,
      expired: error instanceof Stale && error.revision === 0,
      frozen:
        error instanceof Stale
          ? error.revision === 0
            ? "409 stale · lease expired"
            : "409 stale · token retired"
          : error instanceof Error
            ? error.message.slice(0, 100)
            : "Query failed",
    });
  };
  async solve(recipe?: Recipe) {
    const gen = this.retire();
    this.publish({ busy: true, pending: null });
    try {
      if (recipe?.events.length) await this.world.remove();
      await this.running;
      if (gen !== this.generation) return;
      const solved = await this.world.solve();
      if (gen !== this.generation) return;
      this.token = solved.steerToken;
      const { options, elapsedMs: solveMs } = solved;
      const via = recipe?.via ?? null;
      const custom = via && this.token ? (await this.world.steer(this.token, via)).option : null;
      const index = recipe
        ? options.findIndex((o) => JSON.stringify(o.polyline) === JSON.stringify(recipe.path))
        : 0;
      if (
        recipe &&
        JSON.stringify((custom ?? options[index])?.polyline) !== JSON.stringify(recipe.path)
      )
        throw Error("Pinned path unavailable at this revision");
      if (gen !== this.generation) return;
      this.publish({
        ...initial,
        custom,
        via,
        index: Math.max(index, 0),
        options,
        solveMs,
        revision: this.world.revision,
        steerMs: undefined,
        replyMs: undefined,
        paintMs: undefined,
        decoded: undefined,
        frozen: this.token ? null : "NO_ROUTE · solve unavailable",
      });
    } catch (e) {
      if (gen === this.generation) this.freeze(e);
    }
  }
  choose = (index: number) => {
    if (this.state.busy || this.state.frozen) return;
    this.retire();
    this.publish({ index, via: null, pending: null, custom: null, trial: null });
  };
  move = (point: Point, start = performance.now()) => {
    if (this.state.busy || this.state.frozen || !this.token || this.closed) return;
    const generation = ++this.generation;
    this.queued = { point, start, generation };
    this.publish({ pending: point });
    if (!this.running) this.running = this.drain();
  };
  private async drain() {
    while (this.queued && this.token) {
      const { point, start, generation }: Steering = this.queued;
      this.queued = null;
      try {
        const { option, elapsedMs } = await this.world.steer(this.token, point);
        const decoded = performance.now();
        if (generation !== this.generation) continue;
        const path = [from, point, to];
        const trial = option ? null : { path, ...(await this.world.sweep(path)) };
        if (generation !== this.generation) continue;
        this.publish({
          pending: null,
          via: point,
          trial,
          custom: option,
          steerMs: elapsedMs,
          decoded,
          replyMs: decoded - start,
          paintMs: undefined,
        });
      } catch (e) {
        if (generation === this.generation) this.freeze(e);
      }
    }
    this.running = null;
  }
  painted = (decoded: number) => {
    if (this.state.decoded === decoded && this.state.paintMs === undefined)
      this.publish({ paintMs: performance.now() - decoded });
  };
  async remove() {
    if (!this.token || this.state.busy || this.state.frozen || this.world.revision !== 1) return;
    this.retire();
    this.publish({ busy: true, pending: null });
    try {
      await this.running;
      if (this.closed) return;
      const invalidated = await this.world.remove();
      if (this.closed) return;
      this.publish({ revision: this.world.revision, invalidated, trial: null });
      // Reuse the old field with the NEW revision to test token invalidation, not a bad revision.
      await this.world.steer(this.token, clash);
      this.freeze(Error("Old token accepted · replay stopped"));
    } catch (e) {
      this.freeze(e);
    }
  }
}
export type Source = "live" | "fixture";
type Session = { replay: Replay; recipe?: Recipe; notice?: string };
export function useSession(address?: string) {
  const [request, set] = useState<{ source?: Source; address?: string }>({ address });
  const [session, show] = useState<Session | null>(null);
  const [error, fail] = useState("");
  useEffect(() => {
    let closed = false;
    let replay: Replay | undefined;
    async function connect() {
      show(null);
      fail("");
      const recipe = request.address ? await decode(request.address) : undefined;
      const source = recipe ? (recipe.scene === artifactId ? "live" : "fixture") : request.source;
      let world: World, notice: string | undefined;
      if (source === "fixture") world = fixtureWorld();
      else {
        try {
          const health = await readHealth();
          if (closed) return;
          if (!health.replayArtifactPresent) throw Error("Chadds capture unavailable");
          world = await openWorld();
        } catch (e) {
          if (recipe) throw Error("Pinned Chadds source unavailable");
          notice = e instanceof Error ? e.message.slice(0, 70) : "Host unavailable";
          world = fixtureWorld();
        }
      }
      if (closed) {
        world.close();
        return;
      }
      replay = new Replay(world);
      await replay.solve(recipe);
      if (recipe && replay.read().frozen) throw Error("Pinned route unavailable");
      if (!closed) show({ replay, recipe, notice });
    }
    void connect().catch((e) => {
      replay?.close();
      if (!closed) fail(e instanceof Error ? e.message.slice(0, 90) : "Replay unavailable");
    });
    return () => {
      closed = true;
      replay?.close();
    };
  }, [request]);
  return { session, error, restart: (source: Source) => set({ source }) };
}
export function useReplay(replay: Replay) {
  const state = useSyncExternalStore(replay.subscribe, replay.read);
  const selected = state.custom ?? state.options[state.index];
  return {
    ...state,
    selected,
    point: state.pending ?? state.via ?? selected?.polyline[1] ?? clash,
  };
}
export type Reading = ReturnType<typeof useReplay>;
