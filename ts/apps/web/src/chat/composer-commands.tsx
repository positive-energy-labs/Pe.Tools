// The typed layer: one "/" menu with the composer's own commands and the engine's commands and
// skills together. A composer command opens the composer's own control at its own mark, and its
// word is the word that control uses; an engine command or skill is text Pea receives.
import type { LaneId } from "@pe/agent-contracts/pea-session";
import { ComposerCommands } from "@pe/agent-contracts/pea-session";
import { listOf } from "@pe/kit/lang/list";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
import { Schema } from "effect";
import { useRef, useState, type KeyboardEvent } from "react";
import { useEnvironmentReading } from "#/host/environment-state";
import { MENTION_KINDS } from "#/workbench/mention-kind";

/** The composer's own commands, in the order of the marks they open: the left cluster, then the
 *  gauges and the strip. */
const COMPOSER_COMMANDS = [
  ["attach", "Attach files"],
  ["open", "Open a Revit document"],
  ["engine", "Choose the engine"],
  ["model", "Choose the model"],
  ["reasoning", "Choose the reasoning"],
  ["fast", "Choose fast or not fast"],
  ["context", "Show the context window"],
  ["subagents", "Show the subagents"],
  ["captures", "Show the captures and files"],
  ["stop", "Stop the running turn"],
] as const;
export type ComposerCommand = (typeof COMPOSER_COMMANDS)[number][0];
/** The commands whose control has a search, so a word after them is its query. */
const TAKES_QUERY = new Set<ComposerCommand>(["engine", "model", "reasoning", "fast"]);

export type CommandRow = (
  | { name: ComposerCommand; kind: "composer" }
  | {
      name: string;
      kind: "command" | "skill";
    }
) & {
  description?: string;
  refusal?: string;
};

const GROUP = { composer: "Composer", command: "Engine commands", skill: "Skills" } as const;

/** One list: the composer's commands first, then the engine's; a composer word shadows an engine
 *  command of the same name, because the word already names a control here. */
function commandRows(
  refusals: Partial<Record<ComposerCommand, string>>,
  engine: ComposerCommands,
): CommandRow[] {
  const own = COMPOSER_COMMANDS.map(
    ([name, description]): CommandRow => ({
      name,
      kind: "composer",
      description,
      refusal: refusals[name],
    }),
  );
  const taken = new Set<string>(own.map(({ name }) => name));
  return [...own, ...engine.filter(({ name }) => !taken.has(name))];
}

/** A typed composer command: "/model sonnet" is the model rung opened with "sonnet" as its query. */
function parseCommand(text: string) {
  const match = /^\/([\w-]+)(?:\s+(.*))?$/.exec(text.trim());
  const name = COMPOSER_COMMANDS.find(([word]) => word === match?.[1])?.[0];
  return name ? { name, query: match?.[2]?.trim() || undefined } : undefined;
}

const decode = Schema.decodeUnknownOption(ComposerCommands);
const SkillIcon = MENTION_KINDS.skill.icon;

export function useComposerCommands({
  lane,
  text,
  prefilled,
  area,
  refusals,
  setText,
  run,
  refuse,
}: {
  lane: LaneId | undefined;
  text: string;
  /** A status word's command covers the draft: only composer commands are offered, since an
   *  engine command or skill would replace the draft it covers. */
  prefilled: boolean;
  area: HTMLTextAreaElement | null;
  refusals: Partial<Record<ComposerCommand, string>>;
  setText: (text: string, skill?: string) => void;
  run: (name: ComposerCommand, query?: string) => void;
  /** Say why a typed command did not run, at the send. */
  refuse: (reason: string) => void;
}) {
  const { reading } = useEnvironmentReading(
    lane ? { kind: "agent-composer-commands", lane } : null,
  );
  const engine = listOf(reading, (value) => {
    const decoded = decode(value);
    return decoded._tag === "Some" ? decoded.value : [];
  });
  const rows = commandRows(refusals, prefilled ? [] : engine.items);
  const [dismissed, setDismissed] = useState(false);
  const activeRow = useRef<CommandRow | null>(null);
  const query = /^\/(\S*)$/.exec(text)?.[1];
  const needle = (query ?? "").toLowerCase();
  const matched =
    query !== undefined
      ? rows.filter((row) => !needle || row.name.toLowerCase().includes(needle))
      : [];
  const open = !dismissed && query !== undefined && matched.length > 0;
  const typed = parseCommand(text);
  const pick = (row: CommandRow, query?: string) => {
    if (row.refusal) return;
    setDismissed(true);
    if (row.kind === "composer") return run(row.name, query);
    const replacement = `/${row.name} `;
    setText(replacement, row.kind === "skill" ? row.name : undefined);
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(replacement.length, replacement.length);
    });
  };

  return {
    open,
    skillFor: (text: string) => {
      const name = /^\/(\S+)/.exec(text.trimStart())?.[1];
      return engine.items.find((command) => command.kind === "skill" && command.name === name)
        ?.name;
    },
    reset: () => setDismissed(false),
    onKeyDown(event: KeyboardEvent) {
      // Plain Enter on a whole typed composer command ("/model sonnet") runs it; the menu is closed
      // once an argument follows the word. Ctrl/Cmd+Enter is the send path: it sends the text.
      const plain = !event.shiftKey && !event.metaKey && !event.ctrlKey;
      // Open or not, Ctrl/Cmd+Enter leaves the menu to the send: a shadowed engine word ("/context")
      // reaches the engine this way.
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        setDismissed(true);
        return false;
      }
      if (!open && event.key === "Enter" && plain && typed) {
        const row = rows.find(({ name }) => name === typed.name);
        if (!row) return false;
        event.preventDefault();
        if (typed.query && !TAKES_QUERY.has(typed.name))
          refuse(`/${typed.name} takes nothing after it; Ctrl+Enter sends the text to Pea`);
        else if (row.refusal) refuse(row.refusal);
        else pick(row, typed.query);
        return true;
      }
      if (!open) return false;
      if (event.key === "Tab" && !event.shiftKey && activeRow.current) {
        event.preventDefault();
        pick(activeRow.current);
      }
      return true;
    },
    menu: (
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (!next) setDismissed(true);
        }}
      >
        <PopoverContent
          anchor={area?.form ?? undefined}
          side="top"
          initialFocus={false}
          finalFocus={false}
          aria-label="Commands"
          className="flex w-[min(28rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<CommandItem & { row: CommandRow }>
            label="Commands"
            owner={area}
            maxHeight="min(20rem, 45dvh)"
            header={
              lane && !prefilled && engine.status === "pending" ? (
                <OutcomeLine kind="busy" label="Reading engine commands…" />
              ) : lane && !prefilled && engine.status === "failed" && engine.failure ? (
                <OutcomeLine kind="error" label={engine.failure} />
              ) : null
            }
            groups={(["composer", "command", "skill"] as const).map(
              (kind): CommandGroup<CommandItem & { row: CommandRow }> => ({
                key: kind,
                label: GROUP[kind],
                count: false,
                items: matched
                  .filter((row) => row.kind === kind)
                  .map((row) => ({
                    value: row.name,
                    row,
                    lead: row.kind === "skill" ? <SkillIcon aria-hidden /> : undefined,
                    label: <span className="face-mono">/{row.name}</span>,
                    aside: row.kind === "composer" ? row.description : undefined,
                    refusal: row.refusal,
                  })),
              }),
            )}
            empty="No matching commands"
            detail={({ row }) => (row.kind === "composer" ? undefined : row.description)}
            onActiveChange={(item) => {
              activeRow.current = item?.row ?? null;
            }}
            onEscape={() => setDismissed(true)}
            onPick={({ row }) => pick(row)}
          />
        </PopoverContent>
      </Popover>
    ),
  };
}
