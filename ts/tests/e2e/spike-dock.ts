// SPIKE (J-G0-S3, throwaway): drive /pods in the bespoke frame and in `?dock` and record what holds.
// node --import jiti/register tests/e2e/spike-dock.ts <origin> <outDir> <phase>
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { wait } from "./owned-runtime.ts";

const [origin = "http://127.0.0.1:5173", out = ".artifacts/s3", phase = "look"] =
  process.argv.slice(2);
await mkdir(out, { recursive: true });
const log: unknown[] = [];
const note = (step: string, data: unknown) => {
  log.push({ step, data });
  console.log(step, JSON.stringify(data));
};
const browser = await openBrowser({ mode: "headless" });
try {
  const page = await browser.page();
  try {
    const errors: unknown[] = [];
    page.subscribe(({ method, params }) => {
      if (method === "Runtime.exceptionThrown") errors.push(params);
      if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type))
        errors.push({
          console: params.type,
          args: params.args?.map((a: any) => a.value ?? a.description),
        });
      if (method === "Network.loadingFailed")
        errors.push({ net: params.errorText, id: params.requestId });
    });
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    const g = gestures(page, { trace: join(out, "gestures.jsonl") });
    const ready = (dock: boolean) =>
      wait(
        async () =>
          (await page.evaluate(
            (dock) =>
              (dock
                ? document.querySelectorAll(".dv-groupview [data-pane-id]").length
                : document.querySelectorAll("[data-pane-id]").length) >= 3 &&
              !!document.querySelector('[aria-label="pod members"]')
                ? true
                : null,
            dock,
          )) ?? undefined,
        "panes drawn",
        60_000,
      );
    const panes = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.dataset.paneId ?? "", x: r.x, y: r.y, w: r.width, h: r.height };
        }),
      );
    const dockShape = () =>
      page.evaluate(() => ({
        groups: [...document.querySelectorAll<HTMLElement>(".dv-groupview")].map((gv) => ({
          tabs: [...gv.querySelectorAll<HTMLElement>(".dv-tab")].map((t) => t.textContent),
          panes: [...gv.querySelectorAll<HTMLElement>("[data-pane-id]")].map(
            (p) => p.dataset.paneId,
          ),
        })),
        overlayPanes: [
          ...document.querySelectorAll<HTMLElement>(".dv-render-overlay [data-pane-id]"),
        ].map((p) => p.dataset.paneId),
      }));

    // --- baseline: bespoke frame
    await page.send("Page.navigate", { url: `${origin}/pods` });
    await wait(
      async () =>
        (await page.evaluate(() => document.readyState === "complete")) ? true : undefined,
      "load",
      30_000,
    );
    await page.evaluate(() => (localStorage.removeItem("pe.spike.dock"), null));
    await page.send("Page.reload", {});
    await ready(false);
    note("bespoke.panes", await panes());
    await g.shot(join(out, "bespoke.png"));

    // --- dockview frame
    await page.evaluate(() => (localStorage.setItem("pe.spike.dock", "1"), null));
    await page.send("Page.reload", {});
    await ready(true).catch(async (e) => {
      await g.shot(join(out, "dock-fail.png"));
      note("dock.fail", {
        errors,
        dv: await page.evaluate(() => ({
          dv: document.querySelectorAll(".dv-dockview").length,
          groups: document.querySelectorAll(".dv-groupview").length,
          tabs: [...document.querySelectorAll(".dv-tab")].map((t) => t.textContent),
          panes: [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map(
            (p) => p.dataset.paneId,
          ),
          alerts: [...document.querySelectorAll("[role=alert], details")].map((n) => n.textContent),
        })),
      });
      throw e;
    });
    note("dock.panes", await panes());
    note("dock.shape", await dockShape());
    await g.shot(join(out, "dock.png"));
    note("errors", errors);
    if (phase === "look") throw "done";
    if (phase === "narrow") {
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 760,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      for (const mode of ["bespoke", "dock"] as const) {
        await page.evaluate(
          (m) => (
            m === "dock"
              ? localStorage.setItem("pe.spike.dock", "1")
              : localStorage.removeItem("pe.spike.dock"),
            null
          ),
          mode,
        );
        await page.send("Page.reload", {});
        await ready(mode === "dock").catch(() => null);
        note(
          `${mode}.narrow`,
          await page.evaluate(() => ({
            panes: [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map((el) => {
              const r = el.getBoundingClientRect();
              return {
                id: el.dataset.paneId,
                w: Math.round(r.width),
                h: Math.round(r.height),
                clippedRight: r.right > innerWidth + 1,
              };
            }),
            rails: [...document.querySelectorAll<HTMLElement>("[data-pane-rail-side]")].map((n) =>
              n.textContent?.trim().slice(0, 20),
            ),
            hScroll: document.documentElement.scrollWidth > innerWidth,
          })),
        );
        await g.shot(join(out, `${mode}-narrow.png`));
      }
      throw "done";
    }
    if (phase === "keys") {
      const walk = async (label: string) => {
        await page.evaluate(() => {
          (document.activeElement as HTMLElement | null)?.blur();
          document.querySelector<HTMLElement>('[data-pane-id="members"] input')?.focus();
          return null;
        });
        const stops = [];
        for (let i = 0; i < 14; i++) {
          await g.press("Tab");
          stops.push(
            await page.evaluate(() => {
              const a = document.activeElement as HTMLElement | null;
              if (!a) return null;
              const cs = getComputedStyle(a);
              return {
                tag: a.tagName,
                role: a.getAttribute("role"),
                label: (a.getAttribute("aria-label") ?? a.textContent ?? "").trim().slice(0, 30),
                pane: (a.closest("[data-pane-id]") as HTMLElement | null)?.dataset.paneId ?? null,
                ring:
                  cs.outlineStyle !== "none" && cs.outlineWidth !== "0px"
                    ? `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}`
                    : cs.boxShadow !== "none"
                      ? "box-shadow"
                      : "none",
              };
            }),
          );
        }
        note(`${label}.tabwalk`, stops);
        note(
          `${label}.separators`,
          await page.evaluate(() => ({
            focusableSeparators: document.querySelectorAll('[role="separator"][tabindex="0"]')
              .length,
            dvSashes: document.querySelectorAll(".dv-sash").length,
            dvSashFocusable: [...document.querySelectorAll(".dv-sash")].filter(
              (n) => (n as HTMLElement).tabIndex >= 0,
            ).length,
          })),
        );
      };
      // bespoke first (storage cleared on the earlier reload), then fold + unfold members via its lip
      await page.evaluate(() => (localStorage.removeItem("pe.spike.dock"), null));
      await page.send("Page.reload", {});
      await ready(false);
      await walk("bespoke");
      // keyboard resize on the first separator
      const before = await page.evaluate(() => {
        const s = document.querySelector<HTMLElement>('[role="separator"][tabindex="0"]');
        s?.focus();
        return s?.getAttribute("aria-valuenow") ?? null;
      });
      await g.press("ArrowRight");
      await g.press("ArrowRight");
      note("bespoke.kbResize", {
        before,
        after: await page.evaluate(
          () => document.activeElement?.getAttribute("aria-valuenow") ?? null,
        ),
        ring: await page.evaluate(() => {
          const a = document.activeElement as HTMLElement;
          const c = getComputedStyle(a);
          return `${c.outlineStyle} ${c.outlineWidth} ${c.boxShadow}`;
        }),
      });
      await g.shot(join(out, "bespoke-sepfocus.png"));
      // fold draft: type, fold members via its rail control, unfold, compare
      note("bespoke.type", await g.type({ name: "Search pod members" }, "Profiler"));
      await page.evaluate(() => {
        (window as any).__input = document.querySelector('[data-pane-id="members"] input');
        return null;
      });
      const foldCtl = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("button,[role=button]")]
          .map((b) => b.getAttribute("aria-label") ?? "")
          .filter((l) => /fold|collapse|hide|members/i.test(l)),
      );
      note("bespoke.foldControls", foldCtl);
      const read = () =>
        page.evaluate(() => {
          const live = document.querySelector<HTMLInputElement>('[data-pane-id="members"] input');
          return {
            value: live?.value ?? null,
            sameInput: !!live && live === (window as any).__input,
            connected: !!(window as any).__input?.isConnected,
          };
        });
      const fold =
        foldCtl.find((l) => /fold|collapse/i.test(l) && /members/i.test(l)) ??
        foldCtl.find((l) => /fold|collapse/i.test(l));
      if (fold) {
        note("bespoke.fold", await g.click({ name: fold }));
        note("bespoke.draft.folded", await read());
        await g.shot(join(out, "bespoke-folded.png"));
        const unfold = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>("button,[role=button]")]
            .map((b) => b.getAttribute("aria-label") ?? "")
            .filter((l) => /members|expand|unfold|open/i.test(l)),
        );
        note("bespoke.unfoldControls", unfold);
        const u = unfold.find((l) => /members/i.test(l)) ?? unfold[0];
        if (u) note("bespoke.unfold", await g.click({ name: u }));
        note("bespoke.draft.unfolded", await read());
      }
      // dock
      await page.evaluate(() => (localStorage.setItem("pe.spike.dock", "1"), null));
      await page.send("Page.reload", {});
      await ready(true);
      await walk("dock");
      await page.evaluate(() => {
        document.querySelector<HTMLElement>(".dv-tab")?.focus();
        return null;
      });
      await g.press("ArrowRight");
      note(
        "dock.tabArrow",
        await page.evaluate(() => (document.activeElement?.textContent ?? "").trim()),
      );
      // F6/Ctrl+M (group focus, keyboard docking) are dockview-enterprise; the console says so above.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-pane-id="members"] input')?.focus();
        return null;
      });
      for (let i = 0; i < 7; i++) await g.press("Tab"); // lands on the "Member fields" tab per the walk
      note(
        "dock.tabFocus",
        await page.evaluate(() => {
          const a = document.activeElement as HTMLElement;
          const after = getComputedStyle(a, "::after");
          const before = getComputedStyle(a, "::before");
          return {
            label: a.textContent?.trim(),
            focusVisible: a.matches(":focus-visible"),
            outline: getComputedStyle(a).outline,
            after: `${after.content} ${after.outline} ${after.boxShadow}`,
            before: `${before.content} ${before.outline}`,
          };
        }),
      );
      await g.shot(join(out, "dock-tabfocus.png"));
      note("errors.keys", errors);
      throw "done";
    }

    // --- draft: real typing into the Members search (React state inside the pane's list)
    const DRAFT = "Profiler";
    note("type", await g.type({ name: "Search pod members" }, DRAFT));
    await page.evaluate(() => {
      const w = window as any;
      w.__input = document.querySelector('[data-pane-id="members"] input');
      w.__pane = document.querySelector('[data-pane-id="members"]');
      const scroller = [...w.__pane.querySelectorAll("*")].find(
        (n: HTMLElement) =>
          n.scrollHeight > n.clientHeight + 20 && getComputedStyle(n).overflowY !== "visible",
      ) as HTMLElement | undefined;
      w.__scroller = scroller ?? null;
      return null;
    });
    const draft = (label: string) =>
      page
        .evaluate(() => {
          const w = window as any;
          const live = document.querySelector<HTMLInputElement>('[data-pane-id="members"] input');
          return {
            value: live?.value ?? null,
            rows: document.querySelectorAll(
              '[data-pane-id="members"] [role="option"], [data-pane-id="members"] [role="row"]',
            ).length,
            sameInput: !!live && live === w.__input,
            samePane: w.__pane === document.querySelector('[data-pane-id="members"]'),
            connected: !!w.__input?.isConnected,
            visible: !!live && live.getBoundingClientRect().width > 0,
            active: document.activeElement?.tagName ?? null,
          };
        })
        .then((d) => (note(`draft.${label}`, d), d));
    await draft("typed");

    // trusted HTML5 drag: press on the tab, intercept Chrome's drag, then drop at a point.
    const tabRect = (title: string) =>
      page.evaluate((title) => {
        const t = [...document.querySelectorAll<HTMLElement>(".dv-tab")].find(
          (t) => t.textContent?.trim() === title,
        );
        const r = t?.getBoundingClientRect();
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }, title);
    const groupRect = (paneId: string) =>
      page.evaluate((paneId) => {
        const gv = document.querySelector(`[data-pane-id="${paneId}"]`)?.closest(".dv-groupview");
        const c = gv?.querySelector(".dv-content-container") ?? gv;
        const r = c?.getBoundingClientRect();
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
      }, paneId);
    const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
      await page.send("Input.setInterceptDrags", { enabled: true });
      let data: any = null;
      const off = page.subscribe(({ method, params }) => {
        if (method === "Input.dragIntercepted") data = params.data;
      });
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
      await page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...from,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      for (let i = 1; i <= 6; i++)
        await page.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          button: "left",
          buttons: 1,
          x: from.x + ((to.x - from.x) * i) / 6,
          y: from.y + ((to.y - from.y) * i) / 6,
        });
      const got = await wait(async () => data ?? undefined, "drag intercepted", 5000).catch(
        () => null,
      );
      if (got) {
        for (const type of ["dragEnter", "dragOver", "dragOver"] as const)
          await page.send("Input.dispatchDragEvent", { type, ...to, data: got });
        await page.send("Input.dispatchDragEvent", { type: "drop", ...to, data: got });
      }
      await page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...to,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      await page.send("Input.setInterceptDrags", { enabled: false });
      (off as any)?.();
      return !!got;
    };

    // MOVE: Members tab into the Runs group (tabbed together)
    {
      const from = (await tabRect("Members"))!;
      const r = (await groupRect("runs"))!;
      note("move.dragged", await drag(from, { x: r.x + r.w / 2, y: r.y + r.h / 2 }));
      note("move.shape", await dockShape());
      await draft("afterMove");
      await g.shot(join(out, "dock-move.png"));
    }
    // HIDE-BY-TAB: activate Runs (Members hidden in its tabset), then back to Members
    {
      note("tab.runs", await g.click({ role: "tab", name: "Runs" }));
      await draft("hiddenTab");
      note("tab.members", await g.click({ role: "tab", name: "Members" }));
      await draft("afterTabBack");
    }
    // SPLIT: Members tab onto the bottom edge of Member fields (new group below)
    {
      const from = (await tabRect("Members"))!;
      const r = (await groupRect("sheet"))!;
      note("split.dragged", await drag(from, { x: r.x + r.w / 2, y: r.y + r.h - 8 }));
      note("split.shape", await dockShape());
      await draft("afterSplit");
      await g.shot(join(out, "dock-split.png"));
    }
    // FOLD analogues (dockview has no rail fold): maximize another group, then restore; hide group.
    {
      note(
        "fold.maximize",
        await page.evaluate(() => {
          const api: any = Object.values((window as any).__docks).find((d: any) =>
            d.getPanel("members"),
          ) as any;
          api.getPanel("sheet").api.maximize();
          return api.hasMaximizedGroup();
        }),
      );
      await draft("whileOtherMaximized");
      await g.shot(join(out, "dock-maximized.png"));
      await page.evaluate(
        () => (
          (
            Object.values((window as any).__docks).find((d: any) => d.getPanel("members")) as any
          ).exitMaximizedGroup(),
          null
        ),
      );
      await draft("afterRestore");
      await page.evaluate(
        () => (
          (Object.values((window as any).__docks).find((d: any) => d.getPanel("members")) as any)
            .getPanel("members")
            .group.api.setVisible(false),
          null
        ),
      );
      await draft("groupHidden");
      await page.evaluate(
        () => (
          (Object.values((window as any).__docks).find((d: any) => d.getPanel("members")) as any)
            .getPanel("members")
            .group.api.setVisible(true),
          null
        ),
      );
      await draft("groupShown");
      await page.evaluate(() => {
        const api: any = Object.values((window as any).__docks).find((d: any) =>
          d.getPanel("members"),
        ) as any;
        api.addFloatingGroup(api.getPanel("members"), { x: 200, y: 200, width: 300, height: 400 });
        return null;
      });
      await draft("floated");
      await g.shot(join(out, "dock-floated.png"));
    }
    note("errors.final", errors);
  } finally {
    await page.release();
  }
} catch (e) {
  if (e !== "done") throw e;
} finally {
  await browser.close();
  await writeFile(join(out, `log-${phase}.json`), JSON.stringify(log, null, 2));
}
