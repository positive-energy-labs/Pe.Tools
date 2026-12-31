import { expect, test } from "vite-plus/test";
import { withRevit, type Proof } from "./src/with-revit.ts";

type Pod = "document-profiler" | "snowdon-ducts" | "snowdon-circuits";

const host = { web: true };
const windows = [
  { screen: false, how: "windowless, Show says why not" },
  { screen: true, how: "on screen, Show selects it in Revit" },
];
const NO_WINDOW =
  "is open without a Revit window, so it has no window to show elements in. Open it in a Revit window and try again.";
const LENS = "Pe lens";

interface Cell {
  readonly edit?: { readonly value: unknown; readonly by: string };
}

interface Kept {
  readonly url: string;
  readonly origin: string;
  readonly document: { readonly key?: string };
  readonly window?: object;
  readonly focus: { readonly elementIds?: number[] } | null;
}

type Page = Awaited<ReturnType<Proof["page"]>>;

const shows = ({ page }: Page, box: string, value: string) =>
  expect
    .poll(() =>
      page.evaluate(
        (where) =>
          document.querySelector<HTMLInputElement>(`${where}:not(:disabled)`)?.value ?? null,
        box,
      ),
    )
    .toBe(value);

function pods(proof: Proof) {
  const { host, doc, script } = proof;
  const json = async (path: string, init?: RequestInit) => {
    const response = await host.fetch(path, init);
    const body = await response.text();
    expect(response.status, `${path}: ${body.slice(0, 2000)}`).toBe(200);
    return JSON.parse(body);
  };
  const post = (path: string, body: object) =>
    json(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const draft = (pod: Pod, rest = "") =>
    `/pe/route-state/${pod}${rest}?target=${encodeURIComponent(doc.key)}`;

  return {
    async open(pod: Pod, page: string) {
      const { sessions } = await host.run("host.topology", {});
      const { sessionId } = sessions.find((row) =>
        row.openDocuments?.some((d) => d.key === doc.key),
      )!;
      const query = new URLSearchParams({
        target: doc.key,
        session: sessionId!,
        surface: "revit-strip",
      });
      return proof.page(`/pages/${pod}--${page}/?${query}`);
    },
    saved: async <T = Cell>(pod: Pod, cell: string) =>
      (await json(draft(pod))).doc[cell] as T | undefined,
    async undoOnce(pod: Pod) {
      const works = [{ binding: "document", route: pod, target: doc.key }];
      const { undo } = (await post("/pe/reads/value", { read: "work.timeline", args: { works } }))
        .value;
      expect(undo, "the person has a step to undo").toBeTruthy();
      await post(draft(pod, "/history"), { works, direction: "undo", expected: undo });
    },
    selection: () =>
      script<{ view: string | null; selected: number[] }>(
        "Result(new { view = uidoc?.ActiveView?.Name, selected = selection.Select(id => id.Value).ToArray() });",
      ),
    async picture({ page }: Page) {
      await expect
        .poll(() =>
          page.evaluate(
            () => document.querySelector<HTMLImageElement>("#picture img")?.naturalWidth ?? 0,
          ),
        )
        .toBeGreaterThan(0);
      const url = await page.evaluate(
        () => new URL(document.querySelector<HTMLImageElement>("#picture img")!.src).pathname,
      );
      const { captures } = await json("/captures");
      const kept = (captures as Kept[]).map((row) => ({
        url: row.url,
        key: row.document.key,
        origin: row.origin,
        kind: row.window ? "window" : "view",
      }));
      expect(kept, "the picture on the Page is kept for this model").toContainEqual(
        expect.objectContaining({ url, key: doc.key }),
      );
      return (captures as Kept[]).find((row) => row.url === url)?.focus?.elementIds ?? [];
    },
  };
}

test(
  "document profiler, windowless: reads the model with the limit a person typed, keeps it, and undoes it once",
  withRevit({ year: 2026, model: "snowdon-26", host }, async (proof) => {
    const { open, saved } = pods(proof);
    const limit = '[data-cell="maxElements"]';
    const first = await open("document-profiler", "profile");
    await shows(first, limit, "");
    await first.type(limit, "2000");
    await first.press("Tab");
    await expect
      .poll(() => saved("document-profiler", "maxElements"))
      .toMatchObject({ edit: { value: 2000, by: "human" } });
    await first.click({ role: "button", name: "Read plans" });
    await expect.poll(first.text, { timeout: 180_000 }).toMatch(/mechanicalPlans [1-9]\d* /);
    expect(await first.text()).toContain("plansComplete true");

    const again = await open("document-profiler", "profile");
    await shows(again, limit, "2000");
    await again.click({ role: "button", name: "Profile" });
    await expect
      .poll(again.text, { timeout: 180_000 })
      .toMatch(/input \{"maxElements":2000\}.* visited 2000 · capped true/);
    await again.shot("profile.png");

    await again.click("#undo");
    await shows(again, limit, "");
    expect((await saved("document-profiler", "maxElements"))?.edit).toBeUndefined();
  }),
);

const LARGEST_RUN = `using Autodesk.Revit.DB.Mechanical;
var run = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
    .OrderByDescending(system => system.DuctNetwork?.Size ?? 0).First();
Result(new { name = run.Name, fittings = run.DuctNetwork.Cast<Element>()
    .Where(part => part is FamilyInstance && part.Category?.Id.Value == (long)BuiltInCategory.OST_DuctFitting)
    .Select(part => part.Id.Value).ToArray() });`;

test.for(windows)(
  "duct tour: reads, inspects and pictures the largest run; $how",
  (window, context) =>
    withRevit({ year: 2026, model: "snowdon-26", screen: window.screen, host }, async (proof) => {
      const { open, saved, selection, picture } = pods(proof);
      const run = await proof.script<{ name: string; fittings: number[] }>(LARGEST_RUN);
      expect(run.fittings.length).toBeGreaterThan(0);

      const first = await open("snowdon-ducts", "tour");
      await shows(first, "#note", "");
      await first.type("#note", "Checked on the copy");
      await first.press("Tab");
      await expect
        .poll(() => saved("snowdon-ducts", "note"))
        .toMatchObject({ edit: { value: "Checked on the copy", by: "human" } });

      await first.click("#census");
      await expect.poll(first.text, { timeout: 180_000 }).toContain("Base equipment");
      await first.click("#systems button.pick");
      await first.click("#inspect");
      await expect
        .poll(first.text, { timeout: 180_000 })
        .toContain(`${run.name}: ${Math.min(run.fittings.length, 60)} fittings, `);

      await first.click("#show");
      if (window.screen) {
        await expect.poll(selection).toMatchObject({ view: LENS });
        const { selected } = await selection();
        expect(selected).toHaveLength(Math.min(run.fittings.length, 20));
        expect(run.fittings).toEqual(expect.arrayContaining(selected));
      } else await expect.poll(first.text).toContain(NO_WINDOW);

      await first.click("#capture");
      await expect.poll(first.text, { timeout: 180_000 }).toContain(`${LENS}, exported `);
      const focus = await picture(first);
      expect(focus).not.toHaveLength(0);
      expect(run.fittings).toEqual(expect.arrayContaining(focus));
      await first.shot("ducts.png");

      const again = await open("snowdon-ducts", "tour");
      await shows(again, "#note", "Checked on the copy");
      await again.click("#undo");
      await shows(again, "#note", "");
      expect((await saved("snowdon-ducts", "note"))?.edit).toBeUndefined();
    })(context),
);

const MEASURED_CIRCUIT = `using Autodesk.Revit.DB.Electrical;
var circuits = new FilteredElementCollector(doc).OfClass(typeof(ElectricalSystem)).Cast<ElectricalSystem>()
    .Where(circuit => circuit.SystemType == ElectricalSystemType.PowerCircuit && circuit.BaseEquipment is not null && !string.IsNullOrWhiteSpace(circuit.PanelName)
        && !circuit.PanelName.Contains(",") && circuit.PanelName == circuit.PanelName.Trim()).ToList();
var found = circuits.Where(circuit => circuit.Length > 0 && !circuit.Elements.IsEmpty
    && circuits.Count(other => other.PanelName == circuit.PanelName && other.CircuitNumber == circuit.CircuitNumber) == 1).First();
Result(new { panel = found.PanelName, number = found.CircuitNumber, subject = "UniqueId:" + found.UniqueId,
    feet = UnitUtils.ConvertFromInternalUnits(found.Length, UnitTypeId.Feet),
    loads = found.Elements.Cast<Element>().Select(load => load.Id.Value).ToArray() });`;

test.for(windows)("circuit override: a length typed fast is kept whole; $how", (window, context) =>
  withRevit(
    { year: 2026, model: "snowdon-electrical-26", screen: window.screen, host },
    async (proof) => {
      const { open, saved, undoOnce, selection } = pods(proof);
      const circuit = await proof.script<{
        panel: string;
        number: string;
        subject: string;
        feet: number;
        loads: number[];
      }>(MEASURED_CIRCUIT);
      const typed = "137.25";
      const length = 'input[aria-label="One-way length · ft"]';
      const measured = String(circuit.feet);
      expect(measured).not.toBe(typed);
      const kept = () => saved<Record<string, Cell>>("snowdon-circuits", "overrides");

      const select = async () => {
        const page = await open("snowdon-circuits", "tour");
        await page.type({ role: "textbox", name: "Panel names" }, circuit.panel);
        await page.click({ role: "button", name: "Read circuits" });
        await expect.poll(page.text, { timeout: 180_000 }).toMatch(/ [1-9]\d* read/);
        const name = `Select ${circuit.panel} circuit ${circuit.number}`;
        await page.click({ role: "button", name });
        return page;
      };

      const first = await select();
      if (window.screen) {
        await expect.poll(selection).toMatchObject({ view: LENS });
        expect((await selection()).selected).toEqual(expect.arrayContaining(circuit.loads));
      } else await expect.poll(first.text).toContain(NO_WINDOW);

      await shows(first, length, measured);
      expect(await kept()).toEqual({});
      await first.type(length, "");
      for (const key of typed) await first.press(key);
      await first.press("Enter");
      await expect
        .poll(kept)
        .toMatchObject({ [circuit.subject]: { edit: { value: { length: typed }, by: "human" } } });
      expect(Object.keys((await kept())!)).toEqual([circuit.subject]);

      const again = await select();
      await shows(again, length, typed);
      await again.shot("circuit.png");
      await undoOnce("snowdon-circuits");
      await shows(again, length, measured);
      expect((await kept())?.[circuit.subject]?.edit).toBeUndefined();
    },
  )(context),
);
