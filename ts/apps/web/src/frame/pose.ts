import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import type { LayoutNode } from "@pe/agent-contracts";
import type { GraphFrameAct } from "@pe/kit";
import { useKeepFocus } from "./focus";
import { useMeasured, useReportFloor } from "./measure";
import { hardFloor, solveFrame, type Interaction, type Pose, type Rect } from "./solve";

/** Device pose by admitted Place id (or the dock's fixed key): sizes and folds the person chose.
 * One writer, last write wins. Widths and folds saved before the frame are not read: they reset
 * at the cutover, with no migration. Storage failure never blocks a route. */
const STORAGE = "pe.frame.pose";
export const DOCK_POSE = "frame:dock";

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

function poses() {
  const local = storage();
  if (saved) return saved;
  try {
    const parsed = posesSchema.safeParse(JSON.parse(local?.getItem(STORAGE) ?? "{}"));
    saved = Object.fromEntries(
      Object.entries(parsed.data ?? {}).flatMap(([key, pose]) => (pose ? [[key, pose]] : [])),
    );
  } catch {
    saved = {};
  }
  return saved;
}

function readPose(key: string): Entry {
  storage();
  let entry = entries.get(key);
  if (!entry) entries.set(key, (entry = { pose: poses()[key] ?? NO_POSE, history: NO_HISTORY }));
  return entry;
}

/** Pointer drags, rail presses and focus land here; the solve renders what results. */
function dispatchPose(key: string, act: GraphFrameAct) {
  const { pose, history } = readPose(key);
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
  if (next.pose !== pose) {
    saved = { ...poses(), [key]: next.pose };
    try {
      store?.setItem(STORAGE, JSON.stringify(saved));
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
  return { host, solution, dispatch, leaf, viewport: measured.viewport };
}
