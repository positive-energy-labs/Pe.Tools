// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { use } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Button } from "../src/components/lang/button";
import { Pane } from "../src/components/lang/pane";
import { Work, WorkOwner, useWork } from "../src/components/lang/work";

afterEach(cleanup);

it("ignores domain work ids and derives the Suspense read until it settles", async () => {
  let finish!: () => void;
  const read = new Promise<void>((resolve) => {
    finish = resolve;
  });
  function Reading() {
    use(read);
    return <div data-work="suggestion-id">ready</div>;
  }
  await act(async () => {
    render(
      <Pane title="schedule">
        <Reading />
      </Pane>,
    );
  });
  expect(await screen.findByText("loading schedule…")).toBeTruthy();
  await act(async () => finish());
  await waitFor(() => expect(document.querySelector('[data-slot="pane-work"]')).toBeNull());
  expect(screen.getByText("ready")).toBeTruthy();
});

it("registers one chip, clears it, and keeps nested panes separate", async () => {
  const view = (pending: boolean) => (
    <Pane title="outer">
      <div aria-busy data-work-label="attributes are accessibility only" />
      <Work pending={pending} label="capturing meshes… gestures wait" />
      <Work pending={pending} />
      <Pane title="inner">
        <Work label="inner read" />
      </Pane>
    </Pane>
  );
  const { container, rerender } = render(view(true));
  const outer = screen.getByRole("region", { name: "outer" });
  await waitFor(() =>
    expect(
      outer.querySelector(':scope > [data-slot="pane-field"] > [data-slot="pane-work"]')
        ?.textContent,
    ).toBe("capturing meshes… gestures wait · reading…"),
  );
  expect(container.querySelectorAll('[data-slot="pane-work"]')).toHaveLength(2);
  expect(outer.getAttribute("data-working")).toBe("true");
  expect(outer.getAttribute("aria-busy")).toBe("true");
  rerender(
    <Pane title="outer">
      <Pane title="inner">
        <Work label="inner read" />
      </Pane>
    </Pane>,
  );
  await waitFor(() =>
    expect(
      outer.querySelector(':scope > [data-slot="pane-field"] > [data-slot="pane-work"]'),
    ).toBeNull(),
  );
  expect(container.querySelectorAll('[data-slot="pane-work"]')).toHaveLength(1);
});

it("registers portal work with the pane and removes it when the descendant unmounts", async () => {
  function BusyPortal() {
    useWork(true, "reading choices…");
    return createPortal(<div aria-busy />, document.body);
  }
  const { rerender } = render(
    <Pane>
      <BusyPortal />
    </Pane>,
  );
  expect(await screen.findByText("reading choices…")).toBeTruthy();
  rerender(<Pane>ready</Pane>);
  await waitFor(() => expect(screen.queryByText("reading choices…")).toBeNull());
});

it.each(["onPress", "onClick"] as const)(
  "owns %s promise busy state, prevents repeat presses and claims no success for a void result",
  async (prop) => {
    let finish!: () => void;
    const press = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <Pane>
        <Button label="capture" busy={false} {...{ [prop]: press }}>
          capture
        </Button>
      </Pane>,
    );
    const button = screen.getByRole("button", { name: "capture" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button);
    expect(press).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(document.querySelector('[data-slot="pane-work"]')?.textContent).toBe("capture…"),
    );
    await act(async () => finish());
    expect(button.hasAttribute("aria-busy")).toBe(false);
    await waitFor(() => expect(document.querySelector('[data-slot="pane-work"]')).toBeNull());
    // Only an explicit outcome claims success (1696b861): a void result shows no receipt.
    expect(screen.queryByText("capture complete")).toBeNull();
    expect(document.querySelector(".dl-button-outcome")).toBeNull();
  },
);

it("shows the receipt a promise resolves explicitly", async () => {
  render(
    <Button
      label="capture"
      onPress={async () => ({ kind: "receipt" as const, label: "capture complete" })}
    >
      capture
    </Button>,
  );
  fireEvent.click(screen.getByRole("button", { name: "capture" }));
  expect(await screen.findByText("capture complete")).toBeTruthy();
});

it.each(["refused", "error"] as const)(
  "shows a %s outcome under its button with alert semantics",
  async (kind) => {
    render(
      <Button
        label="send"
        onPress={async () => {
          if (kind === "error") throw new Error("cannot send");
          return { message: "cannot send" };
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The action didn’t finish.");
    const details = screen.getByText("Technical details").closest("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("cannot send");
    expect(alert.getAttribute("data-kind")).toBe(kind);
    expect(screen.getByRole("button", { name: "send" }).hasAttribute("aria-busy")).toBe(false);
  },
);

it("sends work outside every pane to the root owner, and marks a header-less pane's own root", async () => {
  const { container, rerender } = render(
    <WorkOwner owner="root" className="contents">
      <Work label="reading…" />
      <Pane>
        <Work label="inner read" />
      </Pane>
    </WorkOwner>,
  );
  const root = container.querySelector('[data-work-owner="root"]')!;
  const pane = container.querySelector('[data-slot="pane"]')!;
  await waitFor(() => expect(root.getAttribute("data-working")).toBe("true"));
  expect(container.querySelector('[data-slot="pane-header"]')).toBeNull();
  expect(pane.getAttribute("data-working")).toBe("true");
  expect(pane.getAttribute("data-work-owner")).toBe("pane");
  rerender(
    <WorkOwner owner="root" className="contents">
      <Pane>ready</Pane>
    </WorkOwner>,
  );
  await waitFor(() => expect(root.hasAttribute("data-working")).toBe(false));
  expect(container.querySelector('[data-slot="pane"]')!.hasAttribute("data-working")).toBe(false);
});
