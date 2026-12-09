import { z } from "zod";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { LensScrollIntent } from "./model";

type Setter<A> = A | ((previous: A) => A);
type StoredIntent = { intent: LensScrollIntent; fromUrl: number | null };
const intentKey = (thread: string) => `pe.lens-intent.${thread}`;

const storedIntentSchema = z.object({
  fromUrl: z.int().nullable(),
  intent: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("tail") }),
    z.object({ kind: z.literal("turn"), turn: z.int().positive() }),
  ]),
});

function storedIntent(thread: string, urlTurn: number | null): LensScrollIntent | undefined {
  try {
    const stored = storedIntentSchema.safeParse(
      JSON.parse(sessionStorage.getItem(intentKey(thread)) ?? "null"),
    );
    if (stored.success && stored.data.fromUrl === urlTurn) return stored.data.intent;
  } catch {
    // Storage access can fail. Keep the URL or initial scroll position.
  }
  return undefined;
}

function createCurrentThreadView(deps: {
  registry: AtomRegistry.AtomRegistry;
  thread: string;
  turn?: number;
}) {
  const urlTurn = deps.turn ?? null;
  const openCallKey = Atom.make<string | null>(null);
  const lensIntent = Atom.make<LensScrollIntent>(
    storedIntent(deps.thread, urlTurn) ??
      (deps.turn ? { kind: "turn", turn: deps.turn } : { kind: "tail" }),
  );
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  const set = <A,>(atom: Atom.Writable<A>, next: Setter<A>) =>
    deps.registry.update(atom, (previous) =>
      typeof next === "function" ? (next as (value: A) => A)(previous) : next,
    );
  const setLensIntent = (next: LensScrollIntent) => {
    const previous = deps.registry.get(lensIntent);
    if (
      next.kind === "tail"
        ? previous.kind === "tail"
        : previous.kind === "turn" && previous.turn === next.turn
    )
      return;
    set(lensIntent, next);
    if (turnTimer) clearTimeout(turnTimer);
    turnTimer = setTimeout(() => {
      const stored: StoredIntent = { intent: next, fromUrl: urlTurn };
      try {
        const key = intentKey(deps.thread);
        sessionStorage.getItem(key);
        sessionStorage.setItem(key, JSON.stringify(stored));
      } catch {
        // The scroll remains local to this view while storage is unavailable.
      }
    }, 250);
  };
  return {
    registry: deps.registry,
    atoms: { openCallKey, lensIntent },
    actions: {
      setOpenCallKey: (value: Setter<string | null>) => set(openCallKey, value),
      setLensIntent,
    },
    dispose() {
      if (turnTimer) clearTimeout(turnTimer);
    },
  };
}

export type CurrentThreadView = ReturnType<typeof createCurrentThreadView>;
const ThreadViewContext = createContext<CurrentThreadView | undefined>(undefined);

export function CurrentThreadViewOwner({
  threadKey,
  registry,
  turn,
  children,
}: {
  threadKey: string;
  registry: AtomRegistry.AtomRegistry;
  turn?: number;
  children: ReactNode;
}) {
  const view = useMemo(
    () => createCurrentThreadView({ registry, thread: threadKey, turn }),
    [registry, threadKey],
  );
  useEffect(() => () => view.dispose(), [view]);
  return <ThreadViewContext.Provider value={view}>{children}</ThreadViewContext.Provider>;
}

export function useCurrentThreadView(): CurrentThreadView {
  const view = useContext(ThreadViewContext);
  if (!view) throw new Error("useCurrentThreadView must be used inside CurrentThreadViewOwner.");
  return view;
}
