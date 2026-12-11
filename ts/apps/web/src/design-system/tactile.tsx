/**
 * `@pe/ui/tactile` specimens: every control live, each with a readout a drive can assert on
 * (`data-swatch` marks the specimen, `<output>` carries its state). The popovers sit inside an
 * `AttentionScope`, so the scope's `host.contains(node)` test is visible on the page: a subject
 * inside the nested popover lights the hover readout and wears its reach rung.
 */
import * as Atom from "effect/reactivity/Atom";
import { useMemo, useState, type ReactNode } from "react";
import { Section } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
  Slider,
  Sortable,
} from "@pe/ui/tactile";
import { AttentionScope, useAttention, type SubjectKey } from "@pe/web-kernel/attention";

const SCOPE = "swatch:tactile";
/** Native buttons the SDK parts render wear write's framed control face. */
const framed = { "data-control": "framed" } as const;

/** A readout line a drive reads: a label and its live value. */
const Readout = (p: { name: string; children: ReactNode }) => (
  <p className="text-ink-2">
    {p.name}:{" "}
    <output aria-label={p.name} className="font-mono text-ink">
      {p.children}
    </output>
  </p>
);

function ScopeReadout(p: { outer: boolean; inner: boolean }) {
  const sets = useAttention(SCOPE);
  const hover = [...sets.hover].join(", ") || "none";
  const selected = [...sets.selected].join(", ") || "none";
  return (
    <>
      <Readout name="popovers open">
        {p.inner ? "outer + nested" : p.outer ? "outer" : "none"}
      </Readout>
      <Readout name="scope hover">{hover}</Readout>
      <Readout name="scope selected">{selected}</Readout>
    </>
  );
}

function Popovers() {
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  const selected = useMemo(() => Atom.make(new Set<SubjectKey>(["duct:2"])), []);
  return (
    <Section label="popover · nested in an attention scope">
      <div data-swatch="tactile-popover" className="grid justify-items-start gap-2">
        <AttentionScope doc={SCOPE} selected={selected}>
          <Popover open={outer} onOpenChange={(open) => (setOuter(open), open || setInner(false))}>
            <PopoverTrigger {...framed}>Configure rules</PopoverTrigger>
            <PopoverContent aria-label="Configure rules" side="bottom" align="start">
              <PopoverTitle>Configure rules</PopoverTitle>
              <PopoverDescription>
                Hover a duct: the scope reaches inside this popover.
              </PopoverDescription>
              <div className="flex flex-wrap items-center gap-2 py-2">
                <button type="button" data-subject="duct:1" className="px-1">
                  Duct 1
                </button>
                <Popover open={inner} onOpenChange={setInner}>
                  <PopoverTrigger {...framed}>Priority</PopoverTrigger>
                  <PopoverContent aria-label="Priority" side="right" align="start">
                    <PopoverTitle>Priority</PopoverTitle>
                    <PopoverDescription>Escape closes this one first.</PopoverDescription>
                    <button type="button" data-subject="duct:2" className="px-1">
                      Duct 2 (selected)
                    </button>
                  </PopoverContent>
                </Popover>
              </div>
              <PopoverClose {...framed}>Done</PopoverClose>
            </PopoverContent>
          </Popover>
        </AttentionScope>
        <ScopeReadout outer={outer} inner={inner} />
      </div>
    </Section>
  );
}

function Modals() {
  return (
    <Section label="dialog · drawer · blurred scrim, depth and slide">
      <div data-swatch="tactile-modal" className="flex flex-wrap items-center gap-2">
        <Dialog>
          <DialogTrigger {...framed}>Rename system</DialogTrigger>
          <DialogContent>
            <DialogTitle>Rename system</DialogTitle>
            <DialogDescription>The name shows on every sheet. Escape cancels.</DialogDescription>
            <div className="flex justify-end gap-2 pt-2">
              <DialogClose {...framed}>Cancel</DialogClose>
            </div>
          </DialogContent>
        </Dialog>
        <Drawer side="right" modal>
          <DrawerTrigger {...framed}>Tune rules</DrawerTrigger>
          <DrawerContent>
            <DrawerTitle>Tune rules</DrawerTitle>
            <DrawerDescription>
              Slides from the right behind a blurred scrim; drag it back or press Escape.
            </DrawerDescription>
            <div className="flex justify-end gap-2 pt-2">
              <DrawerClose {...framed}>Close</DrawerClose>
            </div>
          </DrawerContent>
        </Drawer>
      </div>
    </Section>
  );
}

const GROUPS = [
  { label: "Systems", kind: "system", names: ["Supply Air", "Return Air", "Exhaust Air"] },
  { label: "Families", kind: "family", names: ["Round Duct", "Rectangular Duct", "Flex Duct"] },
  { label: "Equipment", kind: "equipment", names: ["Air Handler", "VAV Box", "Exhaust Fan"] },
] as const;

function Combo() {
  const [value, setValue] = useState<string | null>(null);
  return (
    <Section label="combobox · grouped, filter and select">
      <div data-swatch="tactile-combobox" className="grid gap-2">
        <Combobox
          value={value}
          onValueChange={(next: string | null) => setValue(next)}
          autoHighlight
        >
          <ComboboxField>
            <ComboboxInput aria-label="Filter rows" placeholder="System, family or equipment" />
            <ComboboxClear aria-label="Clear filter">×</ComboboxClear>
            <ComboboxTrigger aria-label="Show filters">▾</ComboboxTrigger>
          </ComboboxField>
          <ComboboxContent sideOffset={6} align="start">
            <ComboboxEmpty>Nothing matches; clear the search.</ComboboxEmpty>
            <ComboboxList>
              {GROUPS.map((group) => (
                <ComboboxGroup key={group.kind}>
                  <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
                  {group.names.map((name) => (
                    <ComboboxItem key={name} value={`${group.kind}:${name}`} label={name}>
                      {name}
                    </ComboboxItem>
                  ))}
                </ComboboxGroup>
              ))}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <Readout name="combobox value">{value ?? "none"}</Readout>
      </div>
    </Section>
  );
}

function Cascade() {
  const [action, setAction] = useState<string | null>(null);
  return (
    <Section label="menu · cascading, hover or arrows">
      <div data-swatch="tactile-menu" className="grid justify-items-start gap-2">
        <Menu onAction={(next: string) => setAction(next)}>
          <MenuTrigger {...framed}>Actions</MenuTrigger>
          <MenuContent align="start">
            <MenuGroup>
              <MenuGroupLabel>Rules</MenuGroupLabel>
              <MenuItem value="recheck">Re-check all rules</MenuItem>
              <MenuItem value="clear-alarms">Clear alarms</MenuItem>
            </MenuGroup>
            <MenuSeparator />
            <MenuSub>
              <MenuSubTrigger>Assign system</MenuSubTrigger>
              <MenuSubContent>
                <MenuItem value="assign:Supply Air">Supply Air</MenuItem>
                <MenuItem value="assign:Return Air">Return Air</MenuItem>
                <MenuSub>
                  <MenuSubTrigger>Exhaust</MenuSubTrigger>
                  <MenuSubContent>
                    <MenuItem value="assign:General Exhaust">General Exhaust</MenuItem>
                    <MenuItem value="assign:Kitchen Exhaust">Kitchen Exhaust</MenuItem>
                  </MenuSubContent>
                </MenuSub>
              </MenuSubContent>
            </MenuSub>
          </MenuContent>
        </Menu>
        <Readout name="menu action">{action ?? "none"}</Readout>
      </div>
    </Section>
  );
}

function Band() {
  const [band, setBand] = useState<readonly number[]>([600, 1400]);
  const [committed, setCommitted] = useState<readonly number[]>(band);
  return (
    <Section label="slider · dual thumb, live and committed">
      <div data-swatch="tactile-slider" className="grid gap-2">
        <Slider
          label="Velocity band"
          thumbLabels={["Minimum velocity", "Maximum velocity"]}
          value={band}
          onValueChange={setBand}
          onValueCommit={setCommitted}
          min={200}
          max={2400}
          step={25}
          minStepsBetweenThumbs={4}
        />
        <Readout name="velocity band">{band.join("–")} FPM</Readout>
        <Readout name="velocity committed">{committed.join("–")} FPM</Readout>
      </div>
    </Section>
  );
}

const EQUIPMENT: Record<string, string> = {
  "ahu-1": "AHU-1 · Air handler",
  "vav-12": "VAV-12 · Terminal",
  "ef-3": "EF-3 · Exhaust fan",
  "fcu-7": "FCU-7 · Fan coil",
  "erv-2": "ERV-2 · Energy recovery",
};

function Reorder() {
  const [order, setOrder] = useState<readonly string[]>(Object.keys(EQUIPMENT));
  return (
    <Section label="sortable · drag, or Space then arrows">
      <div data-swatch="tactile-sortable" className="grid gap-2">
        <Sortable label="Start-up order" value={order} onValueChange={setOrder}>
          {(id, index) => (
            <span className="flex min-w-0 gap-2">
              <span className="font-mono text-ink-2">{index + 1}</span>
              <span className="truncate">{EQUIPMENT[id]}</span>
            </span>
          )}
        </Sortable>
        <Readout name="start-up order">{order.join(", ")}</Readout>
      </div>
    </Section>
  );
}

/** The tactile family's specimens; mount.tsx wraps them in the family's region. */
export function TactileSpecimens() {
  return (
    <>
      <Popovers />
      <Modals />
      <Combo />
      <Cascade />
      <Band />
      <Reorder />
    </>
  );
}
