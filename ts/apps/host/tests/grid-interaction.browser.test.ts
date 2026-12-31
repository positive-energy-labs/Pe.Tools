import { gestures, openBrowser } from "@pe/browser";
import { resolve } from "node:path";
import { createServer } from "vite-plus";
import { expect, onTestFinished, test } from "vite-plus/test";
import { DOC_FENCE, DOC_KEY } from "./action-host.ts";

const HARNESS_HTML = `<!doctype html>
<html lang="en" data-pe>
  <head>
    <meta charset="utf-8" />
    <title>Grid Interaction Proof</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@grid-harness.tsx"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import "@pe/ui/ground.css";
import "@pe/ui/teach";
import { useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext } from "@effect/atom-react";
import {
  Grid,
  type GridCellAddress,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridHandle,
  type GridRefusal,
  type GridRevealTarget,
} from "@pe/ui/grid";
import { AttentionScope, useMention, type SubjectKey } from "@pe/web-kernel/attention";
import {
  ElementActionSubmission,
  ElementMenu,
  SelectInRevitButton,
} from "@pe/web-kernel/revit/element-menu";
import {
  revitScope,
  revitTarget,
  type RevitObservationScope,
} from "@pe/web-kernel/revit/element-target";

interface FanRow {
  readonly id: string;
  readonly elementId: number;
  readonly uniqueId: string;
  readonly subject: SubjectKey;
  readonly mark: string;
  readonly cfm: string;
  readonly esp: string;
  readonly locked?: string;
}

const DOC = ${JSON.stringify(DOC_KEY)};
const FENCE = ${JSON.stringify(DOC_FENCE)};
const SCOPE: RevitObservationScope = {
  document: DOC,
  source: "native",
  act: { key: DOC, fence: FENCE },
};

const ROWS: readonly FanRow[] = Array.from({ length: 40 }, (_, index) => {
  const n = index + 1;
  return {
    id: \`fan-\${n}\`,
    elementId: 1000 + n,
    uniqueId: \`uid-fan-\${n}\`,
    subject: \`element:\${n}\` as SubjectKey,
    mark: \`EF-\${n}\`,
    cfm: "500",
    esp: "0.50",
    ...(n === 4 ? { locked: "Grouped member is locked" } : {}),
  };
});

const COLUMNS: readonly GridColumn<FanRow>[] = [
  { key: "mark", label: "Mark", width: 96, editable: false, pinned: true },
  { key: "cfm", label: "Airflow", unit: "CFM", width: 140, kind: "number" },
  { key: "esp", label: "ESP", unit: "in.wg", width: 120, kind: "number" },
];

type CellKey = \`\${string}/\${string}\`;
const keyOf = (rowId: string, columnKey: string): CellKey => \`\${rowId}/\${columnKey}\`;

interface Overlay {
  readonly value: string;
  readonly stagedBy?: "human" | "pea" | "device";
}

interface RecordedSubmission {
  readonly key: string;
  readonly selectOnly: boolean;
  readonly elementIds: readonly number[];
}

interface HarnessLog {
  commits: readonly (readonly {
    rowId: string;
    columnKey: string;
    value: string;
    intent: string;
  }[])[];
  refusals: readonly { rowId: string; columnKey: string; reason: string; totalCells: number }[];
  revitSubmissions: readonly RecordedSubmission[];
  undoCount: number;
}

const log: HarnessLog = {
  commits: [],
  refusals: [],
  revitSubmissions: [],
  undoCount: 0,
};

const selectedAtom = Atom.make<ReadonlySet<SubjectKey>>(new Set<SubjectKey>()).pipe(Atom.keepAlive);
const registry = AtomRegistry.make();

declare global {
  interface Window {
    __gridLog: HarnessLog;
  }
}
window.__gridLog = log;

function HarnessBody() {
  const mention = useMention();
  const gridRef = useRef<GridHandle>(null);
  const drawerInputRef = useRef<HTMLInputElement>(null);
  const [overlays, setOverlays] = useState<ReadonlyMap<CellKey, Overlay>>(() => new Map());
  const [history, setHistory] = useState<readonly ReadonlyMap<CellKey, Overlay>[]>([]);
  const [reveal, setReveal] = useState<GridRevealTarget | null>(null);
  const [selectedCell, setSelectedCell] = useState<GridCellAddress | null>(null);
  const [pageRefusal, setPageRefusal] = useState<GridRefusal | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [savedCell, setSavedCell] = useState<GridCellAddress | null>(null);

  const getCell = useCallback(
    (row: FanRow, col: GridColumn<FanRow>): GridCellData => {
      const over = overlays.get(keyOf(row.id, col.key));
      const base = col.key === "mark" ? row.mark : col.key === "cfm" ? row.cfm : row.esp;
      if (col.key === "cfm" && row.locked) {
        return {
          value: over?.value ?? base,
          editable: false,
          lockReason: row.locked,
          hint: row.locked,
        };
      }
      return {
        value: over?.value ?? base,
        priorValue: over ? base : undefined,
        stagedBy: over?.stagedBy,
      };
    },
    [overlays],
  );

  const onCommit = useCallback(
    (edits: readonly GridCellEdit[]) => {
      log.commits = [
        ...log.commits,
        edits.map((e) => ({
          rowId: e.rowId,
          columnKey: e.columnKey,
          value: e.value,
          intent: e.intent,
        })),
      ];
      setHistory((prev) => [...prev, overlays]);
      setOverlays((prev) => {
        const next = new Map(prev);
        for (const edit of edits) {
          const k = keyOf(edit.rowId, edit.columnKey);
          if (edit.intent === "drop-draft") {
            next.delete(k);
          } else {
            next.set(k, { value: edit.value, stagedBy: "human" });
          }
        }
        return next;
      });
    },
    [overlays],
  );

  const onUndo = useCallback(() => {
    log.undoCount += 1;
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const prior = prev[prev.length - 1]!;
      setOverlays(prior);
      return prev.slice(0, -1);
    });
  }, []);

  const onRefusal = useCallback((refusal: GridRefusal, edits: readonly GridCellEdit[]) => {
    log.refusals = [
      ...log.refusals,
      {
        rowId: refusal.rowId,
        columnKey: refusal.columnKey,
        reason: refusal.reason,
        totalCells: edits.length,
      },
    ];
  }, []);

  const fan2Target = useMemo(
    () => ({
      ids: [ROWS[1]!.elementId],
      refs: [{ elementId: ROWS[1]!.elementId, uniqueId: ROWS[1]!.uniqueId, kind: "Element" }],
      scope: SCOPE,
    }),
    [],
  );

  return (
    <div style={{ padding: 16, display: "grid", gap: 12 }} {...revitScope(SCOPE)}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input id="evidence-search" aria-label="Evidence note" placeholder="Evidence note" />
        <button
          id="drawing-fan-1"
          type="button"
          {...mention(ROWS[0]!.subject)}
          onClick={() => {
            registry.set(selectedAtom, new Set([ROWS[0]!.subject]));
            setReveal({ rowId: ROWS[0]!.id });
          }}
        >
          Drawing EF-1
        </button>
        <button
          id="drawing-fan-35"
          type="button"
          {...mention(ROWS[34]!.subject)}
          onClick={() => {
            registry.set(selectedAtom, new Set([ROWS[34]!.subject]));
            setReveal({ rowId: ROWS[34]!.id });
          }}
        >
          Drawing EF-35
        </button>
        <button
          id="link-fan-35-without-focus"
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            registry.set(selectedAtom, new Set([ROWS[34]!.subject]));
            setReveal({ rowId: ROWS[34]!.id });
          }}
        >
          Link EF-35
        </button>
        <button
          id="link-fan-35-cell"
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            registry.set(selectedAtom, new Set([ROWS[34]!.subject]));
            setReveal({ rowId: ROWS[34]!.id, columnKey: "cfm" });
          }}
        >
          Link EF-35 cfm
        </button>
        <button
          id="open-drawer"
          type="button"
          onClick={() => {
            setSavedCell(gridRef.current?.getSelectedCell() ?? null);
            setDrawerOpen(true);
            setTimeout(() => drawerInputRef.current?.focus(), 0);
          }}
        >
          Open evidence drawer
        </button>
        <button
          id="select-fan3-cfm"
          type="button"
          onClick={() => setSelectedCell({ rowId: "fan-3", columnKey: "cfm" })}
        >
          Controlled select fan-3 cfm
        </button>
        <button
          id="set-page-refusal"
          type="button"
          onClick={() =>
            setPageRefusal({
              id: "page-refusal-1",
              rowId: "fan-1",
              columnKey: "cfm",
              text: "bad-1",
              reason: "Page refused fan-1 cfm",
              cells: [
                {
                  rowId: "fan-1",
                  columnKey: "cfm",
                  text: "bad-1",
                  reason: "Page refused fan-1 cfm",
                },
                {
                  rowId: "fan-1",
                  columnKey: "esp",
                  text: "bad-2",
                  reason: "Page refused fan-1 esp",
                },
              ],
            })
          }
        >
          Set page refusal
        </button>
        <SelectInRevitButton target={fan2Target} />
      </div>

      {drawerOpen ? (
        <aside id="evidence-drawer" aria-label="Evidence drawer" style={{ padding: 8, border: "1px solid gray" }}>
          <input ref={drawerInputRef} id="drawer-input" aria-label="Citation page" defaultValue="Page 4" />
          <button
            id="close-drawer"
            type="button"
            onClick={() => {
              setDrawerOpen(false);
              gridRef.current?.restoreSelection(savedCell);
            }}
          >
            Close evidence drawer
          </button>
        </aside>
      ) : null}

      <Grid
        ref={gridRef}
        ariaLabel="Fans schedule"
        columns={COLUMNS}
        rows={ROWS}
        getRowId={(row) => row.id}
        getCell={getCell}
        onCommit={onCommit}
        onUndo={onUndo}
        onRefusal={onRefusal}
        refusal={pageRefusal}
        reveal={reveal}
        selectedCell={selectedCell}
        height={260}
        rowAttrs={(row) => ({
          ...mention(row.subject),
          ...revitTarget([row.elementId], [
            { elementId: row.elementId, uniqueId: row.uniqueId, kind: "Element" },
          ]),
        })}
      />
      <ElementMenu />
    </div>
  );
}

function App() {
  const submit = useCallback(async (admission: { key: string; input?: unknown }) => {
    const input = (admission.input ?? {}) as { selectOnly?: boolean; elementIds?: number[] };
    log.revitSubmissions = [
      ...log.revitSubmissions,
      {
        key: admission.key,
        selectOnly: Boolean(input.selectOnly),
        elementIds: input.elementIds ?? [],
      },
    ];
    return {
      id: "rcpt-1",
      state: "succeeded" as const,
      key: admission.key,
      result: {
        note: input.selectOnly ? "Selected in Revit." : "Boxed in Revit.",
        shown: input.elementIds ?? [],
        missing: [],
        hiddenElementIds: [],
        identityVerified: input.elementIds ?? [],
        issues: [],
      },
    };
  }, []);

  return (
    <RegistryContext.Provider value={registry}>
      <ElementActionSubmission value={submit as never}>
        <AttentionScope doc={DOC} selected={selectedAtom}>
          <HarnessBody />
        </AttentionScope>
      </ElementActionSubmission>
    </RegistryContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

async function openHarness() {
  const harnessRoot = resolve(import.meta.dirname, "../../../packages/web-kernel");
  const virtualEntry = resolve(harnessRoot, "__grid_interaction_harness__.tsx");
  const server = await createServer({
    root: harnessRoot,
    configFile: false,
    logLevel: "error",
    define: {
      __PE_WEB_RECEIPT_BUILD__: JSON.stringify({ version: "0.0.0", build: "test", commit: "test" }),
    },
    resolve: { dedupe: ["react", "react-dom"] },
    optimizeDeps: {
      entries: [],
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      fs: { allow: [resolve(import.meta.dirname, "../../..")] },
    },
    plugins: [
      {
        name: "pe:grid-interaction-harness",
        configureServer(srv) {
          srv.middlewares.use(async (req, res, next) => {
            if (req.url === "/" || req.url === "/index.html") {
              const html = await srv.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader("content-type", "text/html");
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === "/@grid-harness.tsx") return virtualEntry;
        },
        load(id) {
          if (id === virtualEntry) return HARNESS_TSX;
        },
      },
    ],
  });
  await server.listen();
  onTestFinished(() => server.close());
  const address = server.httpServer!.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/`;

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  const pageErrors: string[] = [];
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown") {
      const details = (
        params as { exceptionDetails?: { text?: string; exception?: { description?: string } } }
      ).exceptionDetails;
      pageErrors.push(details?.exception?.description ?? details?.text ?? JSON.stringify(params));
    }
    if (method === "Runtime.consoleAPICalled") {
      const call = params as { type?: string; args?: { value?: unknown; description?: string }[] };
      if (call.type === "error") {
        pageErrors.push(
          (call.args ?? []).map((a) => String(a.description ?? a.value ?? "")).join(" "),
        );
      }
    }
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send("Page.navigate", { url });
  await expect
    .poll(async () => ({
      mounted: await page.evaluate(() => Boolean(document.querySelector('[data-grid-cell="0:1"]'))),
      errors: [...pageErrors],
    }))
    .toEqual({ mounted: true, errors: [] });

  return { page, input: gestures(page) };
}

test("Chromium: Grid range paste, single undo, clear vs drop-draft, locked refusal, focus-free linked reveal, deliberate Revit select, and selection restore", async () => {
  const { page, input } = await openHarness();

  const cellText = (coord: string) =>
    page.evaluate(
      (c) =>
        document.querySelector(`[data-grid-cell="${c}"] .pe-grid-cell-value`)?.textContent ?? null,
      coord,
    );
  const cellState = (coord: string) =>
    page.evaluate((c) => {
      const el = document.querySelector<HTMLElement>(`[data-grid-cell="${c}"]`);
      if (!el) return null;
      return {
        old: el.querySelector(".pe-grid-cell-old")?.textContent?.trim() ?? null,
        value: el.querySelector(".pe-grid-cell-value")?.textContent ?? null,
        staged: el.dataset.staged ?? null,
        refused: "gridRefused" in el.dataset,
        damage: "damage" in el.dataset,
        alert: el.querySelector('[role="alert"]')?.textContent ?? null,
        hasInput: Boolean(el.querySelector("input")),
        active: "gridActive" in el.dataset,
      };
    }, coord);
  const log = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __gridLog: {
              commits: { rowId: string; columnKey: string; value: string; intent: string }[][];
              refusals: { rowId: string; columnKey: string; reason: string; totalCells: number }[];
              revitSubmissions: { key: string; selectOnly: boolean; elementIds: number[] }[];
              undoCount: number;
            };
          }
        ).__gridLog,
    );
  const activeElementInfo = () =>
    page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return {
        id: el?.id || null,
        tag: el?.tagName.toLowerCase() || null,
        gridCell: el?.dataset.gridCell ?? null,
      };
    });
  const copyFromGrid = () =>
    page.evaluate(() => {
      const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      const event = new ClipboardEvent("copy", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return { prevented: event.defaultPrevented, text: dt.getData("text/plain") };
    });
  const pasteOnGrid = (tsv: string) =>
    page.evaluate((text) => {
      const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      return true;
    }, tsv);

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "0:1" });
  await input.press("Shift+ArrowDown");
  await input.press("Shift+ArrowDown");
  await pasteOnGrid("450");

  await expect.poll(() => cellText("0:1")).toBe("450");
  expect(await cellText("1:1")).toBe("450");
  expect(await cellText("2:1")).toBe("450");
  expect((await cellState("0:1"))?.staged).toBe("human");
  expect((await log()).commits).toHaveLength(1);
  expect((await log()).commits[0]).toEqual([
    { rowId: "fan-1", columnKey: "cfm", value: "450", intent: "value" },
    { rowId: "fan-2", columnKey: "cfm", value: "450", intent: "value" },
    { rowId: "fan-3", columnKey: "cfm", value: "450", intent: "value" },
  ]);

  await input.press("Control+z");
  await expect.poll(() => cellText("0:1")).toBe("500");
  expect(await cellText("1:1")).toBe("500");
  expect(await cellText("2:1")).toBe("500");
  expect((await log()).undoCount).toBe(1);

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Enter");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName.toLowerCase() ?? null))
    .toBe("input");
  await input.press("Control+z");
  expect((await log()).undoCount).toBe(1);
  await input.press("Escape");
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "0:1" });

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await pasteOnGrid("460");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ old: "500", value: "460", staged: "human" });
  expect(await copyFromGrid()).toEqual({ prevented: true, text: "460" });
  await input.press("Delete");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ old: null, value: "500", staged: null });
  expect((await log()).commits.at(-1)).toEqual([
    { rowId: "fan-1", columnKey: "cfm", value: "", intent: "drop-draft" },
  ]);

  await input.press("Delete");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ old: "500", value: "blank", staged: "human" });
  expect((await log()).commits.at(-1)).toEqual([
    { rowId: "fan-1", columnKey: "cfm", value: "", intent: "clear" },
  ]);
  expect(await copyFromGrid()).toEqual({ prevented: true, text: "" });
  await input.press("Enter");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const el = document.activeElement;
        return el instanceof HTMLInputElement ? el.value : null;
      }),
    )
    .toBe("");
  await input.press("Escape");
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "0:1" });
  await input.press("Control+z");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ old: null, value: "500", staged: null });

  await expect.poll(() => input.click('[data-grid-cell="1:1"]')).toMatchObject({ outcome: "done" });
  await pasteOnGrid("480");
  await expect
    .poll(() => cellState("1:1"))
    .toMatchObject({ old: "500", value: "480", staged: "human" });
  await input.press("Shift+Delete");
  await expect
    .poll(() => cellState("1:1"))
    .toMatchObject({ old: "500", value: "blank", staged: "human" });
  expect(await copyFromGrid()).toEqual({ prevented: true, text: "" });
  expect((await log()).commits.at(-1)).toEqual([
    { rowId: "fan-2", columnKey: "cfm", value: "", intent: "clear" },
  ]);
  await input.press("Control+z");
  await expect
    .poll(() => cellState("1:1"))
    .toMatchObject({ old: "500", value: "480", staged: "human" });
  await input.press("Control+z");
  await expect
    .poll(() => cellState("1:1"))
    .toMatchObject({ old: null, value: "500", staged: null });

  const commitsBeforeLockedPaste = (await log()).commits.length;
  await expect.poll(() => input.click('[data-grid-cell="2:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Shift+ArrowDown");
  await pasteOnGrid("475");

  await expect
    .poll(() => cellState("2:1"))
    .toMatchObject({ old: "500", value: "475", staged: "human" });
  expect((await cellState("3:1"))?.staged).toBeNull();
  expect((await log()).commits).toHaveLength(commitsBeforeLockedPaste + 1);
  expect((await log()).commits.at(-1)).toEqual([
    { rowId: "fan-3", columnKey: "cfm", value: "475", intent: "value" },
  ]);
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector("[data-grid-notice]")?.textContent ?? null),
    )
    .toBe("Skipped 1 locked cell (Grouped member is locked)");
  await input.press("Escape");
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector("[data-grid-notice]")?.textContent ?? null),
    )
    .toBeNull();
  await expect.poll(() => input.click('[data-grid-cell="2:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Control+z");
  await expect
    .poll(() => cellState("2:1"))
    .toMatchObject({ old: null, value: "500", staged: null });

  const commitsBeforePureLocked = (await log()).commits.length;
  await expect.poll(() => input.click('[data-grid-cell="3:1"]')).toMatchObject({ outcome: "done" });
  await pasteOnGrid("475");
  await expect
    .poll(() => cellState("3:1"))
    .toMatchObject({
      refused: true,
      damage: true,
      alert: "Grouped member is locked",
      hasInput: false,
    });
  expect((await log()).commits).toHaveLength(commitsBeforePureLocked);
  expect((await log()).refusals.at(-1)).toEqual({
    rowId: "fan-4",
    columnKey: "cfm",
    reason: "Grouped member is locked",
    totalCells: 1,
  });
  await input.press("Escape");
  await expect.poll(() => cellState("3:1")).toMatchObject({ refused: false, alert: null });

  await expect.poll(() => input.click("#set-page-refusal")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ refused: true, alert: "Page refused fan-1 cfm" });
  await expect.poll(() => cellState("0:2")).toMatchObject({ refused: true, alert: null });
  await expect.poll(() => input.click('[data-grid-cell="1:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(() => cellState("0:1")).toMatchObject({ refused: true, alert: null });
  await expect.poll(() => cellState("0:2")).toMatchObject({ refused: true, alert: null });
  await expect.poll(() => input.click('[data-grid-cell="0:2"]')).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => cellState("0:2"))
    .toMatchObject({ refused: true, alert: "Page refused fan-1 esp" });
  await input.press("Escape");
  await expect.poll(() => cellState("0:2")).toMatchObject({ refused: true, alert: null });
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({ refused: true, alert: "Page refused fan-1 cfm" });
  await input.press("Escape");
  await expect.poll(() => cellState("0:1")).toMatchObject({ refused: true, alert: null });
  await expect.poll(() => cellState("0:2")).toMatchObject({ refused: true, alert: null });

  await expect.poll(() => input.click("#evidence-search")).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ id: "evidence-search" });
  await expect
    .poll(() => input.click("#link-fan-35-without-focus"))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const row = document.querySelector<HTMLElement>('[role="row"][data-subject="element:35"]');
        const drawing = document.getElementById("drawing-fan-35");
        return {
          rowMounted: Boolean(row),
          rowRevealed: row ? "gridRevealed" in row.dataset : false,
          rowReach: row?.getAttribute("data-reach") ?? null,
          drawingReach: drawing?.getAttribute("data-reach") ?? null,
        };
      }),
    )
    .toEqual({
      rowMounted: true,
      rowRevealed: true,
      rowReach: "selected",
      drawingReach: "selected",
    });
  expect(await activeElementInfo()).toMatchObject({ id: "evidence-search" });

  await expect.poll(() => input.click("#link-fan-35-cell")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const cell = document.querySelector<HTMLElement>('[data-grid-cell="34:1"]');
        return cell ? "gridRevealed" in cell.dataset : false;
      }),
    )
    .toBe(true);
  expect(await activeElementInfo()).toMatchObject({ id: "evidence-search" });

  await expect.poll(() => input.click("#drawing-fan-1")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .querySelector<HTMLElement>('[role="row"][data-subject="element:1"]')
            ?.getAttribute("data-reach") ?? null,
      ),
    )
    .toBe("selected");
  expect((await log()).revitSubmissions).toEqual([]);

  await expect.poll(() => input.click('[data-grid-cell="1:0"]')).toMatchObject({ outcome: "done" });
  await input.press("ArrowDown");
  await input.press("ArrowUp");
  expect((await log()).revitSubmissions).toEqual([]);

  await page.evaluate(() => {
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="1:0"]')!;
    const rect = cell.getBoundingClientRect();
    cell.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
      }),
    );
    return true;
  });
  await expect
    .poll(() => input.click({ role: "option", name: "Select" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => log().then((l) => l.revitSubmissions))
    .toEqual([{ key: "revit.context.show-elements", selectOnly: true, elementIds: [1002] }]);

  await expect
    .poll(() => input.click({ role: "button", name: "Select in Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => log().then((l) => l.revitSubmissions.length)).toBe(2);
  expect((await log()).revitSubmissions[1]).toEqual({
    key: "revit.context.show-elements",
    selectOnly: true,
    elementIds: [1002],
  });

  await expect.poll(() => input.click('[data-grid-cell="1:0"]')).toMatchObject({ outcome: "done" });
  await input.press("b");
  await input.press("x");
  await expect.poll(() => log().then((l) => l.revitSubmissions.length)).toBe(3);
  expect((await log()).revitSubmissions[2]).toEqual({
    key: "revit.context.show-elements",
    selectOnly: false,
    elementIds: [1002],
  });

  await expect.poll(() => input.click('[data-grid-cell="1:2"]')).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "1:2" });
  await expect.poll(() => input.click("#open-drawer")).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ id: "drawer-input" });
  await expect.poll(() => input.click("#close-drawer")).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "1:2" });
  expect((await cellState("1:2"))?.active).toBe(true);

  await expect.poll(() => input.click("#select-fan3-cfm")).toMatchObject({ outcome: "done" });
  await expect.poll(() => activeElementInfo()).toMatchObject({ gridCell: "2:1" });
}, 60_000);
