import {
  capabilityCatalogSchema,
  type Capability,
  type CapabilityCatalog,
} from "@pe/agent-contracts";
import { listOf } from "@pe/kit/lang/collection";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { useMemo, type Dispatch, type SetStateAction } from "react";
import { previousOf } from "#/host/resource-state";
import { MENTION_KINDS } from "#/workbench/mention-kind";
import type { ChatDraft } from "#/workbench/prompt";
import { chatReading, type ChatReadingHandle } from "./owner-ports";
import { useMachine } from "#/machine/use-machine";
import { liveCatalog, MENTION_GROUP_CAP, mentionFace, useMentions } from "./use-mentions";

// N6: every visited thread mounts a composer and the machine Reading moves often; the catalog is
// parsed once per capabilities Reading, not per composer and per machine tick.
const parsedCatalogs = new WeakMap<object, CapabilityCatalog | undefined>();
function parseCatalog(raw: unknown): CapabilityCatalog | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  if (!parsedCatalogs.has(raw))
    parsedCatalogs.set(raw, capabilityCatalogSchema.safeParse(raw).data);
  return parsedCatalogs.get(raw);
}

export function useComposerMentions(
  handle: ChatReadingHandle,
  draft: ChatDraft,
  setDraft: Dispatch<SetStateAction<ChatDraft>>,
  area: HTMLTextAreaElement | null,
  blocked: boolean,
) {
  const census = useMachine().reading;
  const machine = previousOf(census);
  const fresh = census.state === "ready";
  const read = parseCatalog(previousOf(chatReading(handle, "capabilities")));
  const catalog = useMemo(
    () => read && machine && liveCatalog(read, machine, fresh),
    [read, machine, fresh],
  );
  const mentions = useMentions(draft, setDraft, catalog, area, blocked, !fresh);
  return {
    ...mentions,
    menu: (
      <ListPopup<Capability>
        anchor="caret"
        caret={area?.form ?? null}
        side="top"
        owner={area}
        open={mentions.open}
        onOpenChange={(open) => (open ? undefined : mentions.dismiss())}
        query={mentions.query}
        onCollection={mentions.bind}
        aria-label="Mentions"
        {...listOf(chatReading(handle, "capabilities"), () => mentions.rows)}
        keyOf={(row) => row.key}
        labelOf={(row) => row.title}
        groupOf={(row) => MENTION_KINDS[row.kind].group}
        groupCap={MENTION_GROUP_CAP}
        empty="nothing to mention"
        maxHeight="min(20rem, 45dvh)"
        footer={
          census.state === "failed" ? (
            <OutcomeLine kind="advisory" label="Pea couldn’t check which models are open." />
          ) : !fresh ? (
            <OutcomeLine kind="busy" label="Checking which models are open…" />
          ) : null
        }
        onPick={mentions.pick}
        detail={(row) => catalog && mentionFace(row, catalog).detail}
        row={(row) => {
          const Icon = MENTION_KINDS[row.kind].icon;
          const face = catalog && mentionFace(row, catalog);
          return {
            lead: <Icon aria-hidden />,
            label: face?.title ?? row.title,
            aside: face?.mono ? <span className="face-mono">{face.fact}</span> : face?.fact,
            title: row.key,
          };
        }}
      />
    ),
  };
}
