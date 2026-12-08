import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { z } from "zod";
import { useMention } from "@pe/kit/lang/attention";
import { decode, subjectRefCodeSchema } from "@pe/agent-contracts/subject-ref";
import { Button } from "@pe/kit/lang/button";
import { NarrowChip } from "@pe/kit/lang/chip";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import type { RouteGraphWire as RouteGraphJson } from "@pe/agent-contracts";
import { canonicalEnvironmentInput as identity } from "../../../../packages/agent-contracts/src/route-kernel-environment";
import { openSet, type OpenSet } from "@pe/web-kernel/shell/subject-set";
const rosterSchema = z.array(z.object({ id: z.unknown(), label: z.string() }));
interface SubjectMount {
  picker(field: string): unknown;
  page: { read(): Readonly<Record<string, unknown>> };
  controls: { subject(value: any): unknown };
}
function subjectOf(mount: SubjectMount, data: RouteGraphJson) {
  const field = data.fields[data.subject!.field];
  if (field?.role !== "subject") return null;
  const options = rosterSchema.parse(mount.picker(data.subject!.field) ?? []);
  const value = mount.page.read()[data.subject!.field];
  const many = field.cardinality === "many";
  const known = (id: unknown) => options.some((o) => identity(o.id) === identity(id));
  const set = openSet(
    identity,
    options.map((o) => o.id),
  );
  const current = (
    many ? value : { kind: "ids", ids: value == null ? [] : [value] }
  ) as OpenSet<unknown>;
  const all = current.kind === "all";
  const ids = set.members(current);
  // Ids outside the roster stay out of every move; the alert below names that they were dropped.
  const open: OpenSet<unknown> =
    current.kind === "all"
      ? current
      : {
          kind: "ids",
          ids: ids.filter(known),
          ...(current.active !== undefined && known(current.active)
            ? { active: current.active }
            : {}),
        };
  const move = (next: OpenSet<unknown>) =>
    next === open ? undefined : mount.controls.subject(next);
  const one = (id: unknown) => mount.controls.subject(id ?? null);
  return {
    options,
    many,
    all,
    selected: set.members(open).map(identity),
    active: set.active(open) === undefined ? null : identity(set.active(open)),
    unknown: !all && set.members(open).length < ids.length,
    clear: () => (many ? move({ kind: "ids", ids: [] }) : one(null)),
    toggle: (id: unknown) => (many ? move(set.toggle(open, id)) : one(id)),
    select: (ids: readonly unknown[]) => (many ? move(set.select(open, ids)) : one(ids.at(-1))),
    add: (more: readonly unknown[]) => (many ? move(set.add(open, more)) : one(more.at(-1))),
    remove: (id: unknown) => (many ? move(set.remove(open, id)) : one(null)),
    setActive: (id: unknown) => (many ? move(set.setActive(open, id)) : one(id)),
  };
}
export function SubjectPicker({
  mount,
  data,
  single = false,
}: {
  mount: SubjectMount;
  data: RouteGraphJson;
  single?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const mention = useMention();
  const subject = subjectOf(mount, data);
  if (!subject) return null;
  const { options, many, all, selected, active, unknown } = subject;
  const noun = data.subject!.noun;
  const open = options.filter((o) => selected.includes(identity(o.id)));
  return (
    <>
      {/* Many: every open subject is its own chip with its own ×; the trigger only adds. */}
      {many &&
        (all ? (
          <NarrowChip
            label={`All ${noun}`}
            title={`Every ${noun} is open`}
            onRemove={subject.clear}
          />
        ) : (
          open.map((o) => (
            <span
              key={identity(o.id)}
              data-findings-route={data.key}
              {...(typeof o.id === "string" && decode(o.id).ok
                ? mention(subjectRefCodeSchema.parse(o.id))
                : {})}
            >
              <NarrowChip
                label={o.label}
                selected={identity(o.id) === active}
                title={`Close this ${noun}; the others stay open`}
                onRemove={() => subject.remove(o.id)}
              />
            </span>
          ))
        ))}
      <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
        <PopoverTrigger kind="framed" aria-haspopup="listbox" aria-label={`Choose ${noun}`}>
          <span className="min-w-0 truncate">
            {many ? `Choose ${noun}` : open.map((o) => o.label).join(", ") || `Choose ${noun}`}
          </span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
        </PopoverTrigger>
        <PopoverContent
          aria-label={noun}
          className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<CommandItem & { optionId: unknown }>
            label={noun}
            searchable={options.length > 7}
            autoFocus
            groups={[
              {
                key: "options",
                label: "",
                items: options.map((o) => ({
                  value: identity(o.id),
                  keywords: [o.label],
                  selected: selected.includes(identity(o.id)),
                  optionId: o.id,
                  label: (
                    <span
                      data-findings-route={data.key}
                      {...(typeof o.id === "string" && decode(o.id).ok
                        ? mention(subjectRefCodeSchema.parse(o.id))
                        : {})}
                    >
                      {o.label}
                    </span>
                  ),
                })),
              },
            ]}
            empty={`No ${noun} available`}
            onEscape={() => setPickerOpen(false)}
            onPick={(item) => {
              if (single) subject.select([item.optionId]);
              else subject.toggle(item.optionId);
              if (!many || single) setPickerOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      {many && !single && (
        <>
          <Button
            kind="quiet"
            label={`All ${noun}`}
            onClick={() => mount.controls.subject({ kind: "all" })}
          >
            All
          </Button>
          <Button kind="quiet" label={`No ${noun}`} onClick={subject.clear}>
            None
          </Button>
        </>
      )}
      {unknown && (
        <span role="alert">Some selected {noun} are outside the current roster. Choose again.</span>
      )}
    </>
  );
}
