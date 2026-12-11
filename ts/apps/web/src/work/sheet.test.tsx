// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { stateCells, type CellLayer, type SheetSlot } from "@pe/host-contracts/agent/slots";
import type { WorkDoor } from "./cell-handle";
import { Sheet } from "./sheet";

// jsdom lays nothing out: the grid's virtual body reads its scroller's box to pick the rows it mounts.
for (const side of ["clientWidth", "clientHeight"] as const)
  Object.defineProperty(HTMLElement.prototype, side, { configurable: true, get: () => 480 });
afterEach(cleanup);

/** One draft slot whose read says, per row, what the model holds and what the receipt proved. */
const slot: SheetSlot = {
  draft: true,
  bindings: {
    flow: {
      per: "subject",
      home: { at: "parameter", parameter: "Flow" },
      domain: { kind: "number", unit: "CFM", max: 1000 },
      label: "Flow",
      rowLabel: (_read, row) => `Flow ${row}`,
      model: (read: Record<string, CellLayer>, row) => (row ? read[row] : undefined),
    },
  },
};
const read: Record<string, CellLayer> = {
  human: { value: 400, drift: false },
  pea: { value: 300, drift: false },
  moved: { value: 250, drift: true },
  cleared: { value: 120, drift: false },
  locked: { value: 90, refusal: "This unit has no flow parameter" },
  // `unread` has no layer at all: no receipt evidence either way.
};
const rows = ["human", "pea", "moved", "unread", "cleared", "locked"];
const door = (apply = vi.fn(async () => ({ ok: true as const, revision: 2 }))) => {
  const work: WorkDoor = {
    key: null,
    doc: {
      flow: {
        human: { edit: { value: 500, by: "human" } },
        pea: { edit: { value: 300, by: "pea" } },
        cleared: { edit: { value: null, by: "human" } },
      },
    },
    revision: 1,
    loading: false,
    error: null,
    apply,
    restore: apply,
    undo: apply,
    redo: apply,
  };
  return { work, apply };
};
const at = (row: string) => {
  const el = document.querySelector<HTMLElement>(`[data-sheet-address="flow:${row}"]`)!;
  const [, value, source] = el.querySelectorAll<HTMLElement>("[role=gridcell]");
  return { el, value: value!, source: source! };
};

test("draws the seven axes on the grid: author, model drift, staged difference, unknown and a staged null", () => {
  render(<Sheet slot={slot} work={door().work} read={read} rows={rows} />);
  expect(screen.getByRole("grid", { name: "Sheet cells" })).toBeTruthy();

  // Provenance keeps its author: a person's stage and Pea's are two marks, never one "work".
  const [human, pea] = [at("human"), at("pea")];
  expect(human.el.dataset.source).toBe("human");
  expect(human.value.dataset.staged).toBe("human");
  expect(human.value.dataset.tone).toBeUndefined();
  expect(pea.el.dataset.source).toBe("pea");
  expect(pea.value.dataset.staged).toBe("pea");
  expect(pea.value.dataset.tone).toBe("pea");

  // A stage that differs from the model says what the model holds, and is not the alarm.
  expect(human.value.textContent).toBe("500 CFM");
  expect(human.source.textContent).toBe("human · model 400");
  expect(human.value.hasAttribute("data-damage")).toBe(false);
  expect(pea.source.textContent).toBe("pea");

  // The alarm is the model moving beneath what Pe last wrote, and only that.
  const moved = at("moved");
  expect(moved.el.dataset.modelDrift).toBe("true");
  expect(moved.value.dataset.gridDrift).toBe("250");
  expect(moved.value.hasAttribute("data-damage")).toBe(true);
  expect(moved.value.dataset.staged).toBeUndefined();

  // No receipt is neither drift nor its absence: no alarm, and the cell says the evidence is missing.
  const unread = at("unread");
  expect(unread.el.dataset.modelDrift).toBe("unknown");
  expect(unread.value.hasAttribute("data-damage")).toBe(false);
  expect(unread.source.dataset.hint).toContain("No receipt");
  // Unread is not an unnamed author: the cell says no value was served.
  expect(unread.el.dataset.source).toBe("none");
  expect(unread.source.textContent).toBe("no value · never");
  expect(human.el.dataset.modelDrift).toBe("false");
  expect(human.source.dataset.hint).toBeUndefined();

  // A staged null is a stage: blank, authored, and still differing from the model.
  const cleared = at("cleared");
  expect(cleared.value.dataset.staged).toBe("human");
  expect(cleared.value.textContent).toBe("CFM");
  expect(cleared.source.textContent).toBe("human · model 120");
});

test("stages through the Work door, shows a refusal on its cell, and never opens a locked cell", async () => {
  const { work, apply } = door();
  const outcomes: unknown[] = [];
  render(
    <Sheet
      slot={slot}
      work={work}
      read={read}
      rows={rows}
      onWorkOutcome={(o) => outcomes.push(o)}
    />,
  );
  const edit = (row: string, text: string) => {
    const { value } = at(row);
    fireEvent.pointerDown(value, { button: 0 });
    fireEvent.doubleClick(value);
    const input = screen.getByRole("textbox", { name: "value value" });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  };

  edit("moved", "640");
  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  expect(apply.mock.calls[0]).toMatchObject([
    [{ path: ["flow", "moved", "edit"], value: { value: 640 } }],
    { label: "Edit moved" },
  ]);
  // The request names no author: the host stamps it on the stored cell.
  expect(outcomes).toEqual([{ ok: true, revision: 2 }]);

  // The domain refuses 9999 before anything is sent: the grid marks the cell and reopens the draft.
  edit("unread", "9999");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/1000/);
  expect(at("unread").value.hasAttribute("data-grid-refused")).toBe(true);
  expect(apply).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "value value" }), { key: "Escape" });

  // A row the read refuses is read-only with its reason, and typing never opens it.
  const locked = at("locked").value;
  expect(locked.dataset.hint).toBe("This unit has no flow parameter");
  fireEvent.pointerDown(locked, { button: 0 });
  fireEvent.doubleClick(locked);
  fireEvent.keyDown(locked, { key: "7" });
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("a sheet with no Work reads every cell and locks it with the reason", () => {
  render(
    <Sheet slot={slot} work={null} read={read} rows={["moved"]} readOnly="Read-only opening" />,
  );
  expect(at("moved").value.dataset.hint).toBe("Read-only opening");
  fireEvent.doubleClick(at("moved").value);
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("draws the cells the Host served as they are, and projects its own only when the read carries none", () => {
  // The Host's answer disagrees with everything the browser could project from its Work and read.
  const [hostCell] = stateCells(slot, {
    rows: ["human"],
    work: null,
    read: { human: { value: 77 } },
  });
  const cells = [{ ...hostCell!, source: "pea" as const, freshness: "stale" as const }];
  render(<Sheet slot={slot} work={door().work} read={{ ...read, cells }} rows={rows} />);

  // One row, the Host's: its value, source and freshness, with no browser-staged 500 over it.
  expect(document.querySelectorAll("[data-sheet-address]")).toHaveLength(1);
  const human = at("human");
  expect(human.value.textContent).toBe("77 CFM");
  expect(human.el.dataset.source).toBe("pea");
  expect(human.source.textContent).toBe("pea · stale");
  expect(human.value.dataset.staged).toBeUndefined();
});

test("a store cell's drift names the store, and a parameter's names Revit", () => {
  const stored: SheetSlot = {
    draft: true,
    bindings: {
      flow: { ...slot.bindings.flow!, home: { at: "store", store: "_PE_Store" } },
    },
  };
  render(<Sheet slot={stored} work={null} read={read} rows={["moved"]} />);
  expect(at("moved").value.getAttribute("aria-label")).toBe("value: 250 CFM (Store has 250)");
  cleanup();
  render(<Sheet slot={slot} work={null} read={read} rows={["moved"]} />);
  expect(at("moved").value.getAttribute("aria-label")).toBe("value: 250 CFM (Revit has 250)");
});

test("a multi-row paste is one Work apply and one refusal that counts every refused cell", async () => {
  const { work, apply } = door();
  render(<Sheet slot={slot} work={work} read={read} rows={["moved", "unread", "human", "pea"]} />);
  fireEvent.pointerDown(at("moved").value, { button: 0 });
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: { getData: () => "640\n9999\n8888\n410" },
  });
  fireEvent(screen.getByRole("grid", { name: "Sheet cells" }), paste);

  // The two cells the domain admits land together: one apply, so one undo step.
  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  expect(apply.mock.calls[0]).toMatchObject([
    [
      { path: ["flow", "moved", "edit"], value: { value: 640 } },
      { path: ["flow", "pea", "edit"], value: { value: 410 } },
    ],
    { label: "Edit 2 cells" },
  ]);
  // Both refused cells are told: the first reopens, and its reason counts the other.
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/1000.*1 more cell refused the same way/);
  expect(at("unread").value.hasAttribute("data-grid-refused")).toBe(true);
});

test("a setting cell says where it is changed: Settings from a product sheet, the editor on Settings itself", () => {
  const setting: SheetSlot = {
    bindings: {
      friction: {
        per: "route",
        home: { at: "setting", owner: "ducts", path: ["friction"], tiers: ["project"] },
        domain: { kind: "number" },
      },
    },
  };
  const hint = () =>
    document
      .querySelector<HTMLElement>('[data-sheet-address="friction"]')!
      .querySelectorAll<HTMLElement>("[role=gridcell]")[1]!.dataset.hint;
  render(<Sheet slot={setting} work={null} read={{}} />);
  expect(hint()).toBe("Saved at its home. Change it in Settings");
  cleanup();
  render(
    <Sheet
      slot={setting}
      work={null}
      read={{}}
      settingLock="Saved at its home. Change it in the file editor below"
    />,
  );
  expect(hint()).toBe("Saved at its home. Change it in the file editor below");
});
