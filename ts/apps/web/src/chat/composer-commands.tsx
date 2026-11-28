import { ComposerCommands } from "@pe/agent-contracts/pea-session";
import { filterItems, type Collection } from "@pe/kit/lang/collection";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { Schema } from "effect";
import { useRef, useState, type KeyboardEvent } from "react";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { MENTION_KINDS } from "#/workbench/mention-kind";

type Command = ComposerCommands[number];
const decode = Schema.decodeUnknownOption(ComposerCommands);
const empty: ComposerCommands = [];
const SkillIcon = MENTION_KINDS.skill.icon;

export function useComposerCommands(
  instanceId: string | undefined,
  text: string,
  area: HTMLTextAreaElement | null,
  setText: (text: string, skill?: string) => void,
) {
  const { reading } = useEnvironmentReading(
    instanceId ? { kind: "agent-composer-commands", instanceId } : null,
  );
  const decoded = decode(previousOf(reading));
  const commands = instanceId && decoded._tag === "Some" ? decoded.value : empty;
  const [dismissed, setDismissed] = useState(false);
  const collection = useRef<Collection<Command> | null>(null);
  const query = /^\/(\S*)$/.exec(text)?.[1];
  const open =
    !dismissed &&
    query !== undefined &&
    filterItems(commands, (command) => command.name, "substring", query).length > 0;

  return {
    open,
    skillFor: (text: string) => {
      const name = /^\/(\S+)/.exec(text.trimStart())?.[1];
      return commands.find((command) => command.kind === "skill" && command.name === name)?.name;
    },
    reset: () => setDismissed(false),
    onKeyDown(event: KeyboardEvent) {
      if (!open) return false;
      const cursor = collection.current?.cursor;
      if (event.key === "Tab" && !event.shiftKey && cursor) {
        event.preventDefault();
        collection.current?.pick(cursor);
      }
      return true;
    },
    menu: (
      <ListPopup<Command>
        anchor="caret"
        caret={area?.form ?? null}
        side="top"
        owner={area}
        open={open}
        onOpenChange={(next) => {
          if (!next) setDismissed(true);
        }}
        query={query ?? ""}
        onCollection={(next) => {
          collection.current = next;
        }}
        aria-label="Commands"
        items={commands}
        keyOf={({ name }) => name}
        labelOf={({ name }) => name}
        filter="substring"
        empty="No matching commands"
        maxHeight="min(20rem, 45dvh)"
        onPick={({ name, kind }) => {
          const replacement = `/${name} `;
          setText(replacement, kind === "skill" ? name : undefined);
          requestAnimationFrame(() => {
            area?.focus();
            area?.setSelectionRange(replacement.length, replacement.length);
          });
        }}
        row={({ kind, name }) => ({
          lead: kind === "skill" ? <SkillIcon aria-hidden /> : undefined,
          label: <span className="face-mono">/{name}</span>,
        })}
        detail={({ description }) => description}
      />
    ),
  };
}
