import { actionReceiptSchema } from "@pe/agent-contracts";
import { bindActionObserver } from "@pe/mcps/actions";
import { peClient } from "#/host/pe-client";
import { resolveWorkbenchConfig } from "#/workbench/config";
import { feed, type FeedClient } from "./feed-client";

/**
 * Rebind the action-client's receipt observer onto the tab's one `/feed` stream (ADR 0067,
 * Contract 3). Commands watch terminal `command` facts and re-read the receipt on a gap or right
 * after subscribe, so `useCommand` and every `submitAction` caller need no `resource-stream.ts`.
 */
export function bindActionFeed(
  source: FeedClient = feed,
  client: Pick<typeof peClient, "response"> = peClient,
): () => void {
  return bindActionObserver((id, base, accept, fail) => {
    const owner = new URL(resolveWorkbenchConfig().origin);
    const requested = new URL(base || "/", owner);
    if (requested.origin !== owner.origin || requested.pathname !== "/") {
      fail(Error("This receipt stream belongs to a different host"));
      return () => {};
    }
    let closed = false;
    let inflight: AbortController | null = null;
    const read = () => {
      if (closed) return;
      inflight?.abort();
      const controller = (inflight = new AbortController());
      void client
        .response("actions.read", { query: { id } }, { signal: controller.signal })
        .then(async (response) => {
          if (closed || controller.signal.aborted) return;
          if (!response.ok) return fail(Error(`Action receipt read failed (${response.status})`));
          const parsed = actionReceiptSchema.array().safeParse(await response.json());
          if (!parsed.success) return fail(parsed.error);
          const row = parsed.data.find((candidate) => candidate.id === id);
          if (row && !closed) accept(row);
        })
        .catch((error: unknown) => {
          if (closed || controller.signal.aborted) return;
          fail(error instanceof Error ? error : Error(String(error)));
        });
    };
    const release = source.subscribe({
      fact(fact) {
        if (fact.event.kind === "command" && fact.event.id === id && fact.event.state !== "running")
          read();
      },
      gap() {
        read();
      },
    });
    void source.ready().then(() => {
      if (!closed) read();
    });
    return () => {
      closed = true;
      inflight?.abort();
      release();
    };
  });
}
