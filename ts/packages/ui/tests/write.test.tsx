/** write registry and chord labels (src/write/SPEC.md falsifiers 1–3, as amended by COHESION). */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  Button,
  Cell,
  Switch,
  chordLabel,
  commands,
  press,
  useCommand,
} from "../src/write/index.tsx";
import type { Outcome } from "../src/write/index.tsx";

afterEach(cleanup);

const deferred = () => {
  let resolve!: (o: Outcome) => void;
  const promise = new Promise<Outcome>((r) => (resolve = r));
  return { promise, resolve };
};

function Busy() {
  const s = useCommand("--pe.t.go");
  return <i data-testid="busy">{s.busy ?? "idle"}</i>;
}

describe("registry", () => {
  it("an unmounted name refuses", async () => {
    expect(await press("--pe.t.none", "pea")).toMatchObject({ kind: "refused" });
  });

  it("refuses a repeat while busy for every presser, never queues, and shares state across copies", async () => {
    const d = deferred();
    const fn = vi.fn((_input: unknown, _by: string) => d.promise);
    render(
      <>
        <Button name="--pe.t.go" label="go" act={fn} />
        <Button name="--pe.t.go" label="go" act={fn} />
        <Busy />
      </>,
    );
    expect(commands()).toEqual([{ name: "--pe.t.go", label: "go", refusal: null, busy: false }]);
    let first!: Promise<Outcome | null>;
    act(() => void (first = press("--pe.t.go", "pea", { rows: 2 })));
    expect(fn).toHaveBeenCalledWith({ rows: 2 }, "pea");
    expect(await press("--pe.t.go", "tutorial")).toMatchObject({
      kind: "refused",
      text: "running",
    });
    expect(await press("--pe.t.go", "human")).toMatchObject({ kind: "refused", text: "running" });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("busy").textContent).toBe("pea");
    for (const b of screen.getAllByRole("button"))
      expect([b.getAttribute("aria-busy"), b.getAttribute("aria-disabled")]).toEqual([
        "true",
        "true",
      ]);
    await act(async () => (d.resolve({ kind: "ok", text: "wrote 3" }), await first));
    const lines = screen.getAllByRole("status");
    expect(lines).toHaveLength(2);
    expect(lines[0]!.textContent).toBe("peawrote 3");
    expect(lines[0]!.dataset.tone).toBe("done");
    expect(commands()[0]!.busy).toBe(false);
  });

  it("a refused control never runs its act and answers its reason", async () => {
    const fn = vi.fn();
    render(<Button name="--pe.t.no" label="no" refusal="pick a document" act={fn} />);
    expect(await press("--pe.t.no", "pea")).toMatchObject({
      kind: "refused",
      text: "pick a document",
    });
    expect(fn).not.toHaveBeenCalled();
    expect(screen.getByRole("button").getAttribute("aria-disabled")).toBe("true");
  });

  it("a throw becomes an error line with the message, as an alert", async () => {
    render(<Button name="--pe.t.err" label="err" act={() => Promise.reject(Error("host down"))} />);
    await act(async () => void (await press("--pe.t.err", "human")));
    const line = screen.getByRole("alert");
    expect([line.dataset.outcome, line.dataset.tone, line.textContent]).toEqual([
      "error",
      "caution",
      "host down",
    ]);
  });

  it("the entry leaves with its last control", () => {
    const { unmount } = render(<Button name="--pe.t.bye" label="bye" act={() => undefined} />);
    expect(commands().map((c) => c.name)).toContain("--pe.t.bye");
    unmount();
    expect(commands().map((c) => c.name)).not.toContain("--pe.t.bye");
  });
});

describe("audit rulings (COHESION, write loss audit)", () => {
  it("native attributes pass through; own props never reach the DOM; children give the face", () => {
    render(
      <Button
        label="open"
        commandfor="pop"
        command="toggle-popover"
        aria-expanded={false}
        data-x="1"
      >
        <b>rich</b>
      </Button>,
    );
    const b = screen.getByRole("button", { name: "open" });
    expect([b.getAttribute("commandfor"), b.getAttribute("command"), b.dataset.x]).toEqual([
      "pop",
      "toggle-popover",
      "1",
    ]);
    expect([b.getAttribute("aria-expanded"), b.hasAttribute("label"), b.textContent]).toEqual([
      "false",
      false,
      "rich",
    ]);
  });

  it("a named button keeps its own command over a passed one", () => {
    render(<Button name="--pe.t.own" label="own" commandfor="x" act={() => undefined} />);
    expect(screen.getByRole("button").getAttribute("commandfor")).toBe("pe-commands");
  });

  it("kit-shaped returns fail to compile", () => {
    // @ts-expect-error a string refusal is not an Outcome
    void (<Cell label="c" value={1} commit={() => "nope"} />);
    // @ts-expect-error neither is a { message } refusal
    void (<Switch label="s" checked act={() => ({ message: "nope" })} />);
  });

  it("a switch prints its refusal under its row", () => {
    render(<Switch label="updates" checked={false} refusal="managed by IT" act={() => null} />);
    expect(screen.getByText("managed by IT").dataset.tone).toBe("caution");
  });

  it("a cell shows drift when the model moves under an open edit, and not at rest", async () => {
    const { rerender } = render(<Cell label="w" value={10} model={10} commit={() => null} />);
    const input = screen.getByRole("textbox");
    await act(async () => input.click());
    rerender(<Cell label="w" value={10} model={12} commit={() => null} />);
    expect(input.closest("[data-control]")!.hasAttribute("data-damage")).toBe(true);
    expect(input.dataset.hint).toBe("Revit has 12");
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(input.closest("[data-control]")!.hasAttribute("data-damage")).toBe(false);
  });

  // G5: the families grid prevents arrows itself, so no shipped surface shows a Cell letting one through.
  it("a cell's arrow at rest, handed to its table, moves no caret", () => {
    const moved: string[] = [];
    render(<Cell label="n" value="ab" commit={() => null} onNavigate={(k) => moved.push(k)} />);
    const key = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    act(() => void screen.getByRole("textbox").dispatchEvent(key));
    expect([moved, key.defaultPrevented]).toEqual([["ArrowRight"], true]);
  });
});

describe("chordLabel", () => {
  it("writes the chord for display", () => {
    expect(chordLabel("Escape")).toMatch(/Esc/);
    expect(chordLabel("Mod+S")).toMatch(/S$/);
  });
});
