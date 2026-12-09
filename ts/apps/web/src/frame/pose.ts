import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import type { LayoutNode } from "@pe/agent-contracts";

export type GraphFrameAct =
  | { readonly kind: "size"; readonly split: string; readonly size: number }
  | { readonly kind: "fold"; readonly leaf: string }
  | { readonly kind: "expand"; readonly leaf: string }
  | { readonly kind: "focus"; readonly leaf: string };
import { useKeepFocus } from "./focus";
import { useMeasured, useReportFloor } from "./measure";
import { hardFloor, solveFrame, type Interaction, type Pose, type Rect } from "./solve";

/** Device pose by admitted Place id (or the dock's fixed key): sizes and folds the person chose.
 * One writer, last write wins. Widths and folds saved before the frame are not read: they reset
 * at the cutover, with no migration. Storage failure never blocks a route. */
const STORAGE = "pe.frame.pose";

type Entry = Readonly<{ pose: Pose; history: Interaction }>;
const NO_HISTORY: Interaction = Object.freeze({ focused: null, expanded: null });
const NO_POSE: Pose = Object.freeze({ sizes: Object.freeze({}), folded: Object.freeze([]) });
const listeners = new Set<() => void>();
const entries = new Map<string, Entry>();
let saved: Record<string, Pose> | null = null;
let store: Storage | null = null;

/** A different Storage (cleared site data, a test's stub) starts the cache over. */
function storage() {
  try {
    if (localStorage !== store) {
      store = localStorage;
      saved = null;
      entries.clear();
    }
  } catch {
    store = null;
  }
  return store;
}

const poseSchema = z.object({
  sizes: z.record(z.string(), z.number().positive().finite()).catch({}),
  folded: z.array(z.string()).catch([]),
});
const posesSchema = z.record(z.string(), poseSchema.nullable().catch(null));

function readPoses(local: Storage): Record<string, Pose> {
  const text = local.getItem(STORAGE);
  try {
    const parsed = posesSchema.safeParse(JSON.parse(text ?? "{}"));
    return Object.fromEntries(
      Object.entries(parsed.data ?? {}).flatMap(([key, pose]) => (pose ? [[key, pose]] : [])),
    );
  } catch {
    return {};
  }
}

function poses() {
  const local = storage();
  if (!local) return {};
  if (saved) return saved;
  try {
    return (saved = readPoses(local));
  } catch {
    // Retry storage after a denied read. Only explicit changes update the in-memory pose.
    return {};
  }
}

/** `initial` is the pose a key declares before the person has chosen one. */
function readPose(key: string, initial: Pose = NO_POSE): Entry {
  storage();
  let entry = entries.get(key);
  if (!entry) entries.set(key, (entry = { pose: poses()[key] ?? initial, history: NO_HISTORY }));
  return entry;
}

/** Pointer drags, rail presses and focus land here; the solve renders what results. */
function dispatchPose(key: string, act: GraphFrameAct, initial?: Pose) {
  const observed = readPose(key, initial);
  const { history } = observed;
  const local = storage();
  let current: Record<string, Pose> | undefined;
  if (local && act.kind !== "focus") {
    try {
      current = readPoses(local);
    } catch {
      /* Keep the gesture local while storage is unavailable. */
    }
  }
  const pose = current ? (current[key] ?? initial ?? NO_POSE) : observed.pose;
  const folded = new Set(pose.folded);
  if (act.kind === "focus" && history.focused === act.leaf) return;
  if (act.kind === "fold") folded.add(act.leaf);
  if (act.kind === "expand") folded.delete(act.leaf);
  const next: Entry = {
    pose:
      act.kind === "size"
        ? { ...pose, sizes: { ...pose.sizes, [act.split]: Math.round(act.size) } }
        : act.kind === "focus"
          ? pose
          : { ...pose, folded: [...folded].sort() },
    history: {
      focused: act.kind === "focus" ? act.leaf : history.focused,
      expanded:
        act.kind === "expand"
          ? act.leaf
          : act.kind === "fold" && history.expanded === act.leaf
            ? null
            : history.expanded,
    },
  };
  entries.set(key, next);
  if (next.pose !== pose && current && local) {
    try {
      const stored = { ...current, [key]: next.pose };
      local.setItem(STORAGE, JSON.stringify(stored));
      saved = stored;
    } catch (error) {
      console.warn("ts/apps/web/src/frame/pose.ts: pose not saved", error);
    }
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function usePose(key: string) {
  const entry = useSyncExternalStore(
    subscribe,
    () => readPose(key),
    () => readPose(key),
  );
  const dispatch = useCallback((act: GraphFrameAct) => dispatchPose(key, act), [key]);
  return { ...entry, dispatch };
}

/** One fold the person chose outside any solved tree (the desk's sidebar), with its first-run
 *  state. Only `set` writes it: no address move and no Pea act does. */
export function useFold(key: string, leaf: string, initial: boolean) {
  const start = useMemo<Pose>(
    () => ({ sizes: {}, folded: initial ? [leaf] : [] }),
    [leaf, initial],
  );
  const { pose } = useSyncExternalStore(
    subscribe,
    () => readPose(key, start),
    () => readPose(key, start),
  );
  const set = useCallback(
    (folded: boolean) => dispatchPose(key, { kind: folded ? "fold" : "expand", leaf }, start),
    [key, leaf, start],
  );
  return { folded: pose.folded.includes(leaf), set };
}

/** One solved layout host: measure the host, read the pose at `key`, solve the reduced tree. */
export function useFrameSolve(tree: LayoutNode | null, key: string, caption: Rect | null = null) {
  const host = useRef<HTMLDivElement>(null);
  const { measured, leaf } = useMeasured(host);
  const { pose, history, dispatch } = usePose(key);
  const input = useMemo(
    () => ({ tree, measured: { ...measured, caption }, pose, history }),
    [tree, measured, caption, pose, history],
  );
  const solution = useMemo(() => solveFrame(input), [input]);
  // A frame nested in another frame's leaf holds that leaf open only at its own hard floor.
  useReportFloor(useMemo(() => hardFloor(input), [input]));
  useKeepFocus(`${solution.compact}|${solution.folded.join()}`);
  return {
    host,
    solution,
    dispatch,
    leaf,
    viewport: measured.viewport,
    minimums: measured.minimums,
  };
}
