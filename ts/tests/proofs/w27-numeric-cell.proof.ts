import { gestures } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26", host: { web: true } } as const;

const SEED_W27 = `
var fi = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WhereElementIsNotElementType()
  .OfType<FamilyInstance>()
  .OrderBy(e => e.Id.Value)
  .First();

var tmpSp = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"pe-w27-sp-{System.Guid.NewGuid():N}.txt");
System.IO.File.WriteAllText(tmpSp, "");
var prevSp = doc.Application.SharedParametersFilename;
ElementId paramId;
try {
  doc.Application.SharedParametersFilename = tmpSp;
  var defFile = doc.Application.OpenSharedParameterFile();
  var grp = defFile.Groups.Create("W27");
  var cats = doc.Application.Create.NewCategorySet();
  cats.Insert(doc.Settings.Categories.get_Item(BuiltInCategory.OST_MechanicalEquipment));
  using var tx = new Transaction(doc, "W27 numeric schedule");
  tx.Start();
  var def = grp.Definitions.Create(new ExternalDefinitionCreationOptions("W27_Flow", SpecTypeId.AirFlow) { UserModifiable = true });
  doc.ParameterBindings.Insert(def, doc.Application.Create.NewInstanceBinding(cats), GroupTypeId.MechanicalAirflow);
  doc.Regenerate();
  var p = fi.LookupParameter("W27_Flow") ?? throw new InvalidOperationException("Missing W27_Flow");
  paramId = p.Id;
  fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set("W27-01");
  p.Set(UnitUtils.ConvertToInternalUnits(300.0, UnitTypeId.CubicFeetPerMinute));

  var sched = ViewSchedule.CreateSchedule(doc, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
  sched.Name = "W27 Numeric Schedule";
  var sdef = sched.Definition;
  sdef.IsItemized = true;
  var avail = sdef.GetSchedulableFields();
  var markSf = avail.First(f => f.ParameterId == new ElementId(BuiltInParameter.ALL_MODEL_MARK));
  var flowSf = avail.First(f => f.ParameterId == paramId);
  var markF = sdef.AddField(markSf);
  var flowF = sdef.AddField(flowSf);
  var fo = new FormatOptions(UnitTypeId.CubicFeetPerMinute) { UseDefault = false, Accuracy = 1.0, UnitSymbol = UnitSymbolType.UST_CFM };
  flowF.SetFormatOptions(fo);
  sdef.AddFilter(new ScheduleFilter(markF.FieldId, ScheduleFilterType.Equal, "W27-01"));
  tx.Commit();
  Result(new {
    scheduleId = sched.Id.Value,
    elementId = fi.Id.Value,
    elementUniqueId = fi.UniqueId,
    parameterId = paramId.Value,
    parameterName = "W27_Flow",
  });
} finally {
  doc.Application.SharedParametersFilename = prevSp;
  try { System.IO.File.Delete(tmpSp); } catch {}
}`;

const READBACK_W27 = `
var el = doc.GetElement(Arg<string>("elementUniqueId")) ?? throw new InvalidOperationException("Missing element");
var p = el.LookupParameter("W27_Flow") ?? throw new InvalidOperationException("Missing W27_Flow");
var actualInternal = p.AsDouble();
var expectedCfm = Arg<double>("expectedCfm");
var expectedInternal = UnitUtils.ConvertToInternalUnits(expectedCfm, UnitTypeId.CubicFeetPerMinute);
var tol = Math.Max(1e-6, Math.Abs(expectedInternal) * 1e-6);
Result(new {
  elementUniqueId = el.UniqueId,
  parameterName = p.Definition.Name,
  actualInternal,
  expectedInternal,
  actualCfm = UnitUtils.ConvertFromInternalUnits(actualInternal, UnitTypeId.CubicFeetPerMinute),
  expectedCfm,
  displayValue = p.AsValueString(),
  tolerance = tol,
  withinTolerance = Math.Abs(actualInternal - expectedInternal) <= tol,
});`;

test(
  "W27 live proof on disposable snowdon-26: raw invalid-value detail reply, type one numeric cell, Apply, and independent readback",
  withRevit(want, async (proof) => {
    const seeded = await proof.script<{
      scheduleId: number;
      elementId: number;
      elementUniqueId: string;
      parameterId: number;
      parameterName: string;
    }>(SEED_W27);

    const liveDoc = (await proof.revit.client.listDocs(proof.signal)).documents.find(
      (d) => d.fence.openIncarnationId === proof.doc.fence.openIncarnationId,
    )!;
    const rawDetailEnvelope = await proof.revit.client.invokeOp(
      {
        requestId: randomUUID(),
        opName: "pe.run",
        expectedFence: liveDoc.fence,
        metadata: { via: "sheet.plan", key: proof.doc.key },
        input: {
          mode: "read",
          member: "cs:Pe.App.Host.ParameterBridgeOps.Plan",
          input: {
            edits: [
              {
                elementId: 0,
                uniqueId: seeded.elementUniqueId,
                parameterId: seeded.parameterId,
                value: "",
              },
            ],
            expectedDocumentKey: proof.doc.key,
          },
        },
      },
      proof.signal,
    );
    writeFileSync(
      join(proof.evidence, "raw-detail-parameter-values.json"),
      JSON.stringify(rawDetailEnvelope, null, 2),
    );
    const rawDetailResult = (
      rawDetailEnvelope.result as {
        data?: {
          results?: Array<{ ok?: boolean; code?: string; error?: string; current?: unknown }>;
        };
      }
    )?.data?.results?.[0];
    expect(rawDetailResult).toMatchObject({
      ok: false,
      code: "invalid-value",
      error: "A value is required for Double parameter 'W27_Flow'.",
    });
    expect(rawDetailResult?.current).toBeTruthy();

    const view = await proof.page(
      `/schedules?target=${encodeURIComponent(proof.doc.key)}&schedule=${seeded.scheduleId}`,
    );
    await view.page.send("Emulation.setDeviceMetricsOverride", {
      width: 1600,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(view.page);
    const readCell = () =>
      view.page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
        return {
          val: el?.querySelector(".pe-grid-cell-value")?.textContent?.trim() ?? null,
          staged: el?.getAttribute("data-staged") ?? null,
          hint: el?.getAttribute("data-hint") ?? "",
          body: document.body.innerText.replace(/\s+/g, " "),
        };
      });

    try {
      await expect
        .poll(
          () =>
            readCell().then(
              (c) =>
                Boolean(c.val?.includes("300")) &&
                !c.hint.includes("Reading Parameter Values Work") &&
                /\br0\b/.test(c.body),
            ),
          { timeout: 30_000, interval: 150 },
        )
        .toBe(true);

      await expect
        .poll(() => input.click('[data-grid-cell="0:1"]'))
        .toMatchObject({ outcome: "done" });
      await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
      await expect
        .poll(() => input.type(".pe-grid-cell input", "525 CFM", { replace: true }))
        .toMatchObject({ outcome: "done" });
      await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
      await expect
        .poll(readCell, { timeout: 20_000, interval: 150 })
        .toMatchObject({ staged: "human", val: expect.stringContaining("525") });

      await expect
        .poll(() => input.click({ role: "button", name: "Write to Revit" }))
        .toMatchObject({ outcome: "done" });
      await expect
        .poll(() => input.click({ role: "button", name: "apply" }))
        .toMatchObject({ outcome: "done" });
      await expect
        .poll(readCell, { timeout: 30_000, interval: 150 })
        .toMatchObject({ staged: null, val: expect.stringContaining("525") });

      const shot = (await view.page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(proof.evidence, "w27-live-applied.png"), Buffer.from(shot.data, "base64"));
    } catch (err) {
      const failShot = (await view.page
        .send("Page.captureScreenshot", { format: "png" })
        .catch(() => null)) as { data?: string } | null;
      if (failShot?.data)
        writeFileSync(
          join(proof.evidence, "w27-live-failure.png"),
          Buffer.from(failShot.data, "base64"),
        );
      const dom = await readCell().catch((e) => ({ err: String(e) }));
      writeFileSync(join(proof.evidence, "failure-dom.json"), JSON.stringify(dom, null, 2));
      throw err;
    }

    const readback = await proof.script<{
      elementUniqueId: string;
      parameterName: string;
      actualInternal: number;
      expectedInternal: number;
      actualCfm: number;
      expectedCfm: number;
      displayValue: string;
      tolerance: number;
      withinTolerance: boolean;
    }>(READBACK_W27, { input: { elementUniqueId: seeded.elementUniqueId, expectedCfm: 525 } });
    writeFileSync(
      join(proof.evidence, "w27-live-readback.json"),
      JSON.stringify(readback, null, 2),
    );
    expect(readback.withinTolerance, JSON.stringify(readback)).toBe(true);
  }),
  240_000,
);
