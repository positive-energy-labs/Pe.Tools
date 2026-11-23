import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createRouteOwner } from "#/shell/owner";
export interface ChatSearch {
  readonly thread?: string;
  readonly turn?: number;
  readonly prompt?: string;
  patch(partial: Partial<Omit<ChatSearch, "patch">>, replace?: boolean): Promise<void>;
}

type Setter<A> = A | ((previous: A) => A);

export function createChatPageStore(deps: {
  registry: AtomRegistry.AtomRegistry;
  search: ChatSearch;
  /** `?fixture=`: tab writes stay in this browser and never reach a host thread. */
  local?: boolean;
}) {
  const core = createRouteOwner("chat", deps.registry);
  /** The tray's new-thread draft: with no thread addressed, the chat pane shows it, not Activity. */
  const composing = core.owned("widget/composing", Atom.make(false));
  /** Threads deleted here, so the chat pane's composer bank drops their drafts. */
  const deletedThreads = core.owned("widget/deleted-threads", Atom.make<readonly string[]>([]));
  const set = <A>(verb: string, atom: Atom.Writable<A>, next: Setter<A>) =>
    core.write(verb, atom.label?.[0] ?? "page", () =>
      deps.registry.update(atom, (previous) =>
        typeof next === "function" ? (next as (value: A) => A)(previous) : next,
      ),
    );
  return {
    registry: deps.registry,
    search: deps.search,
    local: deps.local ?? false,
    atoms: {
      composing,
      deletedThreads,
    },
    actions: {
      compose: (draft: boolean) => set("compose", composing, draft),
      forgetThread: (id: string) =>
        set("delete-thread", deletedThreads, (ids) => (ids.includes(id) ? ids : [...ids, id])),
      openThread: (thread: string, replace = false) =>
        deps.search.patch({ thread, prompt: undefined, turn: undefined }, replace),
    },
    runAction: core.runAction,
    dispose() {
      core.dispose();
    },
  };
}

export type ChatPageStore = ReturnType<typeof createChatPageStore>;
