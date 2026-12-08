import {
  capabilityCatalogSchema,
  type Capability,
  type CapabilityCatalog,
} from "@pe/agent-contracts";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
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
  const capReading = chatReading(handle, "capabilities");
  const read = parseCatalog(previousOf(capReading));
  const catalog = useMemo(() => read && liveCatalog(read, machine, fresh), [read, machine, fresh]);
  const mentions = useMentions(draft, setDraft, catalog, area, blocked, !fresh);

  type MentionItem = CommandItem & { row: Capability };
  const groups = useMemo<CommandGroup<MentionItem>[]>(() => {
    const byGroup = new Map<string, MentionItem[]>();
    const counts = new Map<string, number>();
    for (const row of mentions.rows) {
      const seen = counts.get(row.kind) ?? 0;
      if (seen >= MENTION_GROUP_CAP) continue;
      counts.set(row.kind, seen + 1);
      const { group: groupName, icon: Icon } = MENTION_KINDS[row.kind];
      const face = catalog && mentionFace(row, catalog);
      const item: MentionItem = {
        value: row.key,
        row,
        lead: <Icon aria-hidden />,
        label: face?.title ?? row.title,
        aside: face?.mono ? <span className="face-mono">{face.fact}</span> : face?.fact,
        title: row.key,
      };
      byGroup.set(groupName, [...(byGroup.get(groupName) ?? []), item]);
    }
    return [...byGroup].map(([group, items]) => ({ key: group, label: group, items }));
  }, [mentions.rows, catalog]);

  return {
    ...mentions,
    menu: (
      <Popover
        open={mentions.open}
        onOpenChange={(open) => (open ? undefined : mentions.dismiss())}
      >
        <PopoverContent
          anchor={area?.form ?? undefined}
          side="top"
          initialFocus={false}
          finalFocus={false}
          aria-label="Mentions"
          className="flex w-[min(28rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<MentionItem>
            label="Mentions"
            owner={area}
            maxHeight="min(20rem, 45dvh)"
            header={
              capReading.state === "loading" ? (
                <OutcomeLine kind="busy" label="Reading capabilities…" />
              ) : capReading.state === "failed" ? (
                <OutcomeLine kind="error" label={capReading.message} />
              ) : null
            }
            groups={groups}
            empty="nothing to mention"
            detail={({ row }) => catalog && mentionFace(row, catalog).detail}
            footer={
              census.state === "failed" ? (
                <OutcomeLine kind="advisory" label="Pea couldn’t check which models are open." />
              ) : !fresh ? (
                <OutcomeLine kind="busy" label="Checking which models are open…" />
              ) : null
            }
            onActiveChange={(item) => mentions.setActive(item?.row ?? null)}
            onEscape={mentions.dismiss}
            onPick={({ row }) => mentions.pick(row)}
          />
        </PopoverContent>
      </Popover>
    ),
  };
}
