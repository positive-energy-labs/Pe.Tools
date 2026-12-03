import { X } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { PlainList } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";
import type { useComposer } from "#/workbench/use-composer";

type Queued = ReturnType<typeof useComposer>["view"]["queued"][number];

const queuedLabel = ({ text, attachments, context }: Queued) =>
  text.trim() ||
  context.mentions?.map(({ title }) => title).join(", ") ||
  (attachments.length
    ? `${attachments.length} attachment${attachments.length === 1 ? "" : "s"}`
    : "Message");

/** Messages waiting behind the running reply; each can be cancelled before it sends. */
export function QueuedMessages({
  queued,
  pending,
  cancel,
}: {
  queued: readonly Queued[];
  pending: boolean;
  cancel: (run: Queued["run"]) => void;
}) {
  const list = useList({
    items: queued,
    keyOf: ({ run }) => String(run.turn),
    search: (item) => ({ text: [queuedLabel(item)] }),
    state: emptyListState(),
  });
  return (
    <Scroll maxHeight="calc(var(--item-h) * 4)" className="hairline-t">
      <PlainList
        list={list}
        aria-label="Queued messages"
        empty={{ message: "No queued messages", exit: "Send while Pea is running to queue one" }}
        row={(item) => {
          const label = queuedLabel(item);
          return {
            label,
            meta: item.held ? "Paused" : "Queued",
            persistentActions: true,
            actions: (
              <Button
                kind="quiet"
                icon={X}
                label={`Cancel queued message: ${label.slice(0, 80)}`}
                refusal={pending ? "Waiting for the host" : undefined}
                onClick={() => cancel(item.run)}
              />
            ),
          };
        }}
      />
    </Scroll>
  );
}
