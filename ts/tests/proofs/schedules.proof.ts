import type { scheduleGridSnapshotSchema } from "@pe/host-contracts/agent";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

type Snapshot = ReturnType<typeof scheduleGridSnapshotSchema.parse>;

const want = { year: 2026, model: "snowdon-26", host: { web: true } } as const;

const SEED_BEFORE = `
var instances = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WhereElementIsNotElementType()
  .OfType<FamilyInstance>()
  .ToList();
var primaryGroup = instances
  .GroupBy(fi => fi.Symbol.Id.Value)
  .OrderByDescending(g => g.Count())
  .First(g => g.Count() >= 3)
  .OrderBy(fi => fi.Id.Value)
  .ToList();
var symbol = primaryGroup[0].Symbol;

using var tx = new Transaction(doc, "S13 before minimal seed");
tx.Start();
for (int i = 0; i < primaryGroup.Count; i++) {
  var mark = i < 2 ? $"EQ-{i + 1:D2}" : $"HIDDEN-{i - 1:D2}";
  primaryGroup[i].get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set(mark);
  primaryGroup[i].get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set($"inst-{i + 1}");
}
symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.Set("orig-type-note");

var schedule = ViewSchedule.CreateSchedule(doc, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
schedule.Name = "S13 Before Schedule";
var def = schedule.Definition;
def.IsItemized = true;
var avail = def.GetSchedulableFields();
ScheduleField? AddBip(BuiltInParameter bip) {
  var pid = new ElementId(bip);
  var sf = avail.FirstOrDefault(f => f.ParameterId == pid);
  return sf is not null ? def.AddField(sf) : null;
}
var markField = AddBip(BuiltInParameter.ALL_MODEL_MARK);
AddBip(BuiltInParameter.ELEM_FAMILY_AND_TYPE_PARAM);
var typeCommentsField = AddBip(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS);
var commentsField = AddBip(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
if (markField is not null) {
  def.AddFilter(new ScheduleFilter(markField.FieldId, ScheduleFilterType.BeginsWith, "EQ-"));
  def.AddSortGroupField(new ScheduleSortGroupField(markField.FieldId, ScheduleSortOrder.Ascending));
}
tx.Commit();

var visibleIds = new FilteredElementCollector(doc, schedule.Id)
  .WhereElementIsNotElementType()
  .ToElementIds()
  .Select(id => id.Value)
  .ToHashSet();
var allPlaced = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WherePasses(new FamilyInstanceFilter(doc, symbol.Id))
  .OfType<FamilyInstance>()
  .OrderBy(fi => fi.Id.Value)
  .ToList();
var typeParam = symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS);
Result(new {
  scheduleId = schedule.Id.Value,
  scheduleName = schedule.Name,
  typeUniqueId = symbol.UniqueId,
  typeName = $"{symbol.FamilyName}: {symbol.Name}",
  typeCommentsValue = typeParam?.AsString(),
  typeCommentsReadOnly = typeParam?.IsReadOnly,
  totalPlaced = allPlaced.Count,
  visibleCount = allPlaced.Count(fi => visibleIds.Contains(fi.Id.Value)),
  hiddenCount = allPlaced.Count(fi => !visibleIds.Contains(fi.Id.Value)),
  hasTypeCommentsField = typeCommentsField is not null,
  hasCommentsField = commentsField is not null,
});`;

const READBACK_TYPE_AND_INSTANCES = `
var scheduleId = new ElementId(Arg<long>("scheduleId"));
var typeUniqueId = Arg<string>("typeUniqueId");
var symbol = (FamilySymbol)doc.GetElement(typeUniqueId);
var visibleIds = new FilteredElementCollector(doc, scheduleId)
  .WhereElementIsNotElementType()
  .ToElementIds()
  .Select(id => id.Value)
  .ToHashSet();
var allPlaced = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WherePasses(new FamilyInstanceFilter(doc, symbol.Id))
  .OfType<FamilyInstance>()
  .OrderBy(fi => fi.Id.Value)
  .ToList();
Result(new {
  typeUniqueId = symbol.UniqueId,
  typeName = $"{symbol.FamilyName}: {symbol.Name}",
  typeComments = symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.AsString(),
  totalPlaced = allPlaced.Count,
  visibleCount = allPlaced.Count(fi => visibleIds.Contains(fi.Id.Value)),
  hiddenCount = allPlaced.Count(fi => !visibleIds.Contains(fi.Id.Value)),
  instances = allPlaced.Select(fi => new {
    elementId = fi.Id.Value,
    uniqueId = fi.UniqueId,
    mark = fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
    comments = fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(),
    symbolTypeComments = fi.Symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.AsString(),
    inSchedule = visibleIds.Contains(fi.Id.Value),
  }).ToArray(),
});`;

test(
  "S13 BEFORE live reproduction: row 1 then row 2 edit, before-apply reach check, apply, and independent readback of all placed instances",
  withRevit(want, async (proof) => {
    const { host, doc, evidence } = proof;
    const seeded = await proof.script<{
      scheduleId: number;
      scheduleName: string;
      typeUniqueId: string;
      typeName: string;
      typeCommentsValue: string | null;
      typeCommentsReadOnly: boolean | null;
      totalPlaced: number;
      visibleCount: number;
      hiddenCount: number;
      hasTypeCommentsField: boolean;
      hasCommentsField: boolean;
    }>(SEED_BEFORE);
    expect(seeded.visibleCount).toBe(2);
    expect(seeded.totalPlaced).toBeGreaterThanOrEqual(3);
    expect(seeded.hiddenCount).toBeGreaterThanOrEqual(1);
    expect(seeded.typeCommentsReadOnly).toBe(false);
    expect(seeded.typeCommentsValue).toBe("orig-type-note");
    expect(seeded.hasTypeCommentsField).toBe(true);
    expect(seeded.hasCommentsField).toBe(true);

    const readSched = async (key: string, input: object = {}) => {
      const res = await host.fetch("/schedules/readings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-document-key": encodeURIComponent(doc.key),
        },
        body: JSON.stringify({ key, input }),
      });
      const body = await res.text();
      expect(res.status, `${key}: ${body.slice(0, 1000)}`).toBe(200);
      return JSON.parse(body);
    };

    const snap = (await readSched("schedule.grid.snapshot", { scheduleId: seeded.scheduleId }))
      .snapshot as Snapshot;
    const dataRows = snap.rows.filter((r) => r.kind === "Data");
    expect(dataRows).toHaveLength(2);
    const typeColIdx = snap.columns.findIndex((c) =>
      /type comments/i.test(c.headerText || c.fieldName),
    );
    expect(typeColIdx).toBeGreaterThanOrEqual(0);
    const typeColNum = snap.columns[typeColIdx]!.columnNumber;
    expect(dataRows[0]!.bindings.find((b) => b.columnNumber === typeColNum)).toMatchObject({
      isEditable: true,
      isTypeParameter: true,
    });

    const view = await proof.page(
      `/schedules?target=${encodeURIComponent(doc.key)}&schedule=${seeded.scheduleId}`,
    );
    const cell0Sel = `[data-grid-cell="0:${typeColIdx}"]`;
    const cell1Sel = `[data-grid-cell="1:${typeColIdx}"]`;
    await expect
      .poll(() => view.page.evaluate((sel) => Boolean(document.querySelector(sel)), cell0Sel))
      .toBe(true);

    const readCell = (sel: string) =>
      view.page.evaluate((s) => {
        const el = document.querySelector<HTMLElement>(s);
        if (!el) return null;
        return {
          text: el.innerText.replace(/\s+/g, " ").trim(),
          value: el.querySelector(".pe-grid-cell-value")?.textContent ?? null,
          staged: el.dataset.staged ?? null,
          tone: el.dataset.tone ?? null,
          wash: "wash" in el.dataset,
          hint: el.dataset.hint ?? null,
        };
      }, sel);

    const headers = await view.page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".pe-grid-headcell")].map((h) =>
        h.innerText.replace(/\s+/g, " ").trim(),
      ),
    );

    await view.click(cell0Sel);
    await view.press("F2");
    await view.type(".pe-grid-cell input", "ROW-1-VAL", { submit: true });
    await expect.poll(async () => (await readCell(cell0Sel))?.staged).toBe("human");

    const bodyAfterRow1 = await view.text();
    const afterRow1Edit = {
      cell0: await readCell(cell0Sel),
      cell1: await readCell(cell1Sel),
      bodyHasPlacedCount: /placed/i.test(bodyAfterRow1),
      bodyHasTotalPlaced: bodyAfterRow1.includes(String(seeded.totalPlaced)),
    };
    await view.shot("before-row1-edit.png");

    await view.click(cell1Sel);
    await view.press("F2");
    await view.type(".pe-grid-cell input", "ROW-2-VAL", { submit: true });
    await expect.poll(async () => (await readCell(cell1Sel))?.value).toBe("ROW-2-VAL");

    const bodyAfterRow2 = await view.text();
    const cell0AfterRow2 = await readCell(cell0Sel);
    const cell1AfterRow2 = await readCell(cell1Sel);
    const afterRow2Edit = {
      cell0: cell0AfterRow2,
      cell1: cell1AfterRow2,
      firstSilentlyReplaced: cell0AfterRow2?.value === "ROW-2-VAL",
      oldValueHiddenInCell: !cell0AfterRow2?.text.includes("orig-type-note"),
      bodyHasPlacedCountBeforeApply: /placed/i.test(bodyAfterRow2),
      bodyHasTotalPlacedBeforeApply: bodyAfterRow2.includes(String(seeded.totalPlaced)),
    };
    await view.shot("before-row2-edit-no-reach.png");

    await view.click({ role: "button", name: "Write to Revit" });
    await expect.poll(view.text).toContain("ROW-2-VAL");
    const writePreviewText = await view.text();
    await view.shot("before-write-preview.png");

    await view.click({ role: "button", name: "apply" });
    await expect
      .poll(async () => {
        const c = await readCell(cell0Sel);
        return c?.staged === null && c?.value === "ROW-2-VAL";
      })
      .toBe(true);
    await view.shot("before-after-apply.png");

    const readback = await proof.script<{
      typeUniqueId: string;
      typeName: string;
      typeComments: string | null;
      totalPlaced: number;
      visibleCount: number;
      hiddenCount: number;
      instances: Array<{
        elementId: number;
        uniqueId: string;
        mark: string | null;
        comments: string | null;
        symbolTypeComments: string | null;
        inSchedule: boolean;
      }>;
    }>(READBACK_TYPE_AND_INSTANCES, {
      input: { scheduleId: seeded.scheduleId, typeUniqueId: seeded.typeUniqueId },
    });

    expect(readback.typeComments).toBe("ROW-2-VAL");
    expect(readback.totalPlaced).toBe(seeded.totalPlaced);
    expect(readback.visibleCount).toBe(2);
    expect(readback.hiddenCount).toBe(seeded.hiddenCount);
    expect(readback.instances.every((i) => i.symbolTypeComments === "ROW-2-VAL")).toBe(true);

    const report = {
      evidence,
      seeded,
      headers,
      typeHeaderHasTypeNote: /\(type\)/i.test(headers[typeColIdx] ?? ""),
      afterRow1Edit,
      afterRow2Edit,
      writePreviewHasAffectedCount: new RegExp(`${seeded.totalPlaced} placed`, "i").test(
        writePreviewText,
      ),
      readback: {
        typeUniqueId: readback.typeUniqueId,
        typeName: readback.typeName,
        typeComments: readback.typeComments,
        totalPlaced: readback.totalPlaced,
        visibleCount: readback.visibleCount,
        hiddenCount: readback.hiddenCount,
        allInstancesMatchRow2Val: readback.instances.every(
          (i) => i.symbolTypeComments === "ROW-2-VAL",
        ),
        sampleVisible: readback.instances.filter((i) => i.inSchedule),
        sampleHidden: readback.instances.filter((i) => !i.inSchedule).slice(0, 5),
      },
    };
    writeFileSync(join(evidence, "before-live-repro.json"), JSON.stringify(report, null, 2));
    console.log("S13 BEFORE LIVE REPRO:", JSON.stringify(report, null, 2));
  }),
);
