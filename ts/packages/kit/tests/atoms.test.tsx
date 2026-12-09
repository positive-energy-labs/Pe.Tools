// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Plus } from "lucide-react";

import { ArtifactFrame } from "../src/components/lang/artifact-frame";
import { Button, ButtonGroup } from "../src/components/lang/button";
import { FactChip, FileChip, MentionChip, NarrowChip, Tag } from "../src/components/lang/chip";
import { Code, stringify } from "../src/components/lang/code";
import { EmptyState, emptyMark } from "../src/components/lang/empty";
import { Input, Label, Textarea } from "../src/components/lang/input";
import { GestureKey, KeyHint, SelectionBoxKey } from "../src/components/lang/key-hint";
import {
  OutcomeDetails,
  OutcomeLine,
  RunMark,
  runSays,
  runState,
} from "../src/components/lang/outcome";
import { Deferred, Provenance, Section } from "../src/components/lang/section";
import { Switch, SwitchRow } from "../src/components/lang/switch";
import { Switcher } from "../src/components/lang/switcher";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.IntersectionObserver ??= class {
  root = null;
  rootMargin = "";
  scrollMargin = "";
  thresholds = [];
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
} as unknown as typeof IntersectionObserver;

describe("kit generic atoms", () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = (node: ReactNode) => {
    act(() => root.render(node));
  };

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("Button & ButtonGroup emit semantic slots, framed attrs, refusal, and link mode", () => {
    const onPress = vi.fn();
    render(
      <ButtonGroup label="Actions">
        <Button label="Save" kind="commit" onPress={onPress}>
          Save
        </Button>
        <Button label="Sync" refusal="Held for the person" onPress={onPress}>
          Sync
        </Button>
        <Button label="Add" icon={Plus} />
        <Button label="Docs" kind="nav" direction="out" href="https://example.com">
          Docs
        </Button>
      </ButtonGroup>,
    );

    const group = host.querySelector('[data-slot="button-group"]');
    expect(group?.getAttribute("role")).toBe("group");
    expect(group?.getAttribute("aria-label")).toBe("Actions");

    const buttons = host.querySelectorAll('[data-slot="button"]');
    expect(buttons).toHaveLength(4);

    const commit = buttons[0] as HTMLButtonElement;
    expect(commit.dataset.kind).toBe("commit");
    expect(commit.dataset.framed).toBe("");
    expect(commit.dataset.controlFrame).toBe("");
    expect(commit.dataset.tone).toBe("commit");
    expect(commit.dataset.fill).toBe("solid");
    expect(commit.querySelector('[data-slot="button-label"]')?.textContent).toBe("Save");
    act(() => commit.click());
    expect(onPress).toHaveBeenCalledTimes(1);

    const refused = buttons[1] as HTMLButtonElement;
    expect(refused.getAttribute("aria-disabled")).toBe("true");
    expect(refused.getAttribute("aria-description")).toBe("Held for the person");
    act(() => refused.click());
    expect(onPress).toHaveBeenCalledTimes(1);

    const iconOnly = buttons[2] as HTMLButtonElement;
    expect(iconOnly.dataset.kind).toBe("quiet");
    expect(iconOnly.dataset.iconOnly).toBe("");

    const link = buttons[3] as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.dataset.kind).toBe("nav");
  });

  it("Input, Label, and Textarea apply control-frame only on field surfaces", () => {
    render(
      <div>
        <Label htmlFor="f1">Flow</Label>
        <Input id="f1" face="mono" />
        <Input surface="embedded" aria-label="Embedded" />
        <Input type="checkbox" aria-label="Check" />
        <Textarea aria-label="Notes" face="mono" />
        <Textarea aria-label="Inline" surface="embedded" />
      </div>,
    );

    const inputs = host.querySelectorAll('[data-slot="input"]');
    expect(inputs[0]?.hasAttribute("data-control-frame")).toBe(true);
    expect(inputs[0]?.className).toContain("face-mono");
    expect(inputs[1]?.hasAttribute("data-control-frame")).toBe(false);
    expect(inputs[2]?.hasAttribute("data-control-frame")).toBe(false);

    const areas = host.querySelectorAll('[data-slot="textarea"]');
    expect(areas[0]?.hasAttribute("data-control-frame")).toBe(true);
    expect(areas[1]?.hasAttribute("data-control-frame")).toBe(false);
    expect(host.querySelector('[data-slot="label"]')?.textContent).toBe("Flow");
  });

  it("Switch & SwitchRow render size and surface refusal", () => {
    const onChange = vi.fn();
    render(
      <div>
        <Switch aria-label="Dark" size="default" />
        <SwitchRow
          label="Auto-sync"
          checked={false}
          onCheckedChange={onChange}
          refusal="No active model"
          says="Sync changes automatically"
        />
      </div>,
    );

    const switches = host.querySelectorAll('[data-slot="switch"]');
    expect(switches).toHaveLength(2);
    expect(switches[0]?.getAttribute("data-size")).toBe("default");
    expect(switches[1]?.getAttribute("data-size")).toBe("sm");
    expect(
      switches[1]?.getAttribute("aria-disabled") ?? switches[1]?.hasAttribute("disabled"),
    ).toBeTruthy();
    expect(host.querySelector('[data-tone="caution"]')?.textContent).toBe("No active model");
  });

  it("Switcher tracks active option, disabled option, and fires onChange", () => {
    const onChange = vi.fn();
    render(
      <Switcher
        ariaLabel="View mode"
        value="list"
        onChange={onChange}
        options={[
          { value: "list", label: "List", title: "List view" },
          { value: "table", label: "Table", title: "Table view" },
          { value: "3d", label: "3D", title: "Unavailable", disabled: true },
        ]}
      />,
    );

    const group = host.querySelector('[role="group"][aria-label="View mode"]');
    expect(group?.hasAttribute("data-control-frame")).toBe(true);
    const opts = group!.querySelectorAll("button");
    expect(opts[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(opts[0]?.hasAttribute("data-on")).toBe(true);
    expect(opts[2]?.disabled).toBe(true);
    act(() => opts[1]!.click());
    expect(onChange).toHaveBeenCalledWith("table");
  });

  it("Chip family renders FactChip, NarrowChip, Tag, MentionChip, and FileChip", () => {
    const onRemove = vi.fn();
    const onEdit = vi.fn();
    const onOpen = vi.fn();
    render(
      <div>
        <FactChip title="Measured flow" dashed tone="caution">
          1,200 CFM
        </FactChip>
        <NarrowChip
          label="type"
          detail="FDCL-611"
          count={4}
          title="Filter by type"
          onEdit={onEdit}
          onRemove={onRemove}
        />
        <Tag>v2</Tag>
        <MentionChip
          label="ducts"
          kind="route"
          pointer="route:/ducts"
          facts={{ count: 12 }}
          takenAt="2026-12-09T12:00:00Z"
          onRemove={onRemove}
        />
        <FileChip name="spec.pdf" meta="42 KB" title="Spec PDF" open={onOpen} onRemove={onRemove} />
      </div>,
    );

    expect(host.querySelector("[data-seam]")?.textContent).toBe("1,200 CFM");
    expect(host.textContent).toContain("FDCL-611");
    expect(host.textContent).toContain("v2");
    expect(host.textContent).toContain("@ducts");
    expect(host.textContent).toContain("spec.pdf");

    const editBtn = host.querySelector<HTMLButtonElement>('button[aria-label="type FDCL-611"]');
    act(() => editBtn!.click());
    expect(onEdit).toHaveBeenCalledTimes(1);

    const removeBtn = host.querySelector<HTMLButtonElement>(
      "button[aria-label='Remove the \"type FDCL-611\" narrowing']",
    );
    act(() => removeBtn!.click());
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("Section, Provenance, Deferred, EmptyState, and ArtifactFrame render structure", () => {
    render(
      <ArtifactFrame label="Summary" head={<span>Head</span>} foot={<span>Foot</span>}>
        <Section label="Metrics" aside={<span>2 items</span>}>
          <EmptyState story="filter" exit="clear the filter">
            no rows match
          </EmptyState>
          <Provenance>Measured 12:00</Provenance>
          <Deferred>
            <span>Lazy</span>
          </Deferred>
        </Section>
      </ArtifactFrame>,
    );

    const frame = host.querySelector('[data-slot="artifact-frame"]');
    expect(frame?.getAttribute("data-surface")).toBe("artifact");
    expect(frame?.getAttribute("aria-label")).toBe("Summary");
    expect(host.querySelector("h2")?.textContent).toBe("Metrics");
    expect(host.querySelector('[data-story="filter"]')?.textContent).toBe(
      "no rows matchclear the filter",
    );
    expect(emptyMark()).toContain("face-display");
    expect(host.querySelector('[data-deferred="false"]')).not.toBeNull();
  });

  it("OutcomeLine, RunMark, runState, runSays, and OutcomeDetails map states accurately", () => {
    expect(runState("running")).toBe("working");
    expect(runState("completed", true)).toBe("unread");
    expect(runState("completed", false)).toBe("done");
    expect(runState("failed")).toBe("failed");
    expect(runSays("waiting")).toBe("Waiting for you");

    render(
      <div>
        <OutcomeLine kind="receipt" label="Saved" says="3 elements updated" />
        <OutcomeLine kind="error" label="Failed" detail="Stack trace" />
        <RunMark state="unread" />
        <OutcomeDetails detail="Raw detail" />
      </div>,
    );

    expect(host.querySelector('[data-kind="receipt"]')?.getAttribute("role")).toBe("status");
    expect(host.querySelector('[data-kind="error"]')?.getAttribute("role")).toBe("alert");
    expect(host.querySelector('[data-run-mark="unread"]')?.getAttribute("aria-label")).toBe(
      "Finished, not yet read",
    );
    expect(host.querySelectorAll("details")).toHaveLength(2);
  });

  it("KeyHint, SelectionBoxKey, and GestureKey render shortcuts and pointer marks", () => {
    render(
      <div>
        <KeyHint mute>Esc</KeyHint>
        <SelectionBoxKey />
        <GestureKey keys={["Shift"]} pointer="drag" />
      </div>,
    );

    const kbds = host.querySelectorAll("kbd");
    expect(kbds[0]?.textContent).toBe("Esc");
    expect(kbds[0]?.className).toContain("text-ink-mute");
    expect(kbds[1]?.textContent).toBe("BX");
    expect(host.querySelector('[data-gesture="drag"]')).not.toBeNull();
    expect(host.textContent).toContain("drag");
  });

  it("Code highlights known languages, flags unknown grammars, and exports stringify", () => {
    expect(stringify({ a: 1 })).toContain('"a": 1');
    render(
      <div>
        <Code code={'{"a":1}'} lang="json" title="Payload" />
        <Code code="fn main() {}" lang="rust" />
      </div>,
    );

    const panes = host.querySelectorAll("[data-code-pane]");
    expect(panes).toHaveLength(2);
    expect(host.textContent).toContain("Payload");
    expect(host.textContent).toContain("no grammar");
    expect(host.textContent).toContain("1 line");
  });
});
