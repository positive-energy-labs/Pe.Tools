using System.IO;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;
using Pe.Revit.Parameters;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.DocumentData.Schedules.Apply;
using Pe.Revit.DocumentData.Schedules.Collect;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ScheduleCellBindingProofTests {
    private const string FamilyName = "_PE_DA_BindMechEquip";
    private const string MarkA = "PE-A";
    private const string MarkB = "PE-B";
    private const string TypeComment = "TC-1";

    [Test]
    public void Sparse_itemized_rows_distinguish_missing_family_parameters_and_blank_marks(UIApplication uiApplication) {
        const string field = "PE Fan Code";
        const string mark = "W0-GRP-1";
        RunWithBoundSchedule(uiApplication, "Sparse Equipment", "SparseEquipment", false, (doc, fixture, before) => {
            var codeId = Guid.NewGuid();
            var family = RevitFamilyFixtureHarness.CreateFamilyDocument(doc.Application,
                BuiltInCategory.OST_MechanicalEquipment, FamilyName + "WithCode");
            try {
                using (var tx = new Transaction(family, "Add code to one family")) {
                    _ = tx.Start();
                    _ = RevitFamilyFixtureHarness.EnsureFamilyType(family, "Primary");
                    _ = RevitFamilyFixtureHarness.AddSharedFamilyParameter(family,
                        new SharedDefinitionSpec(field, SpecTypeId.String.Text, Guid: codeId));
                    Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
                }
                var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("SparseEquipment");
                var path = RevitFamilyFixtureHarness.SaveDocumentCopy(family, output, "fan-with-code");
                var loaded = RevitFamilyFixtureHarness.LoadFamilyIntoProject(doc.Application, doc, path);
                var symbol = (FamilySymbol)doc.GetElement(loaded!.GetFamilySymbolIds().First());
                var blank = (FamilyInstance)doc.GetElement(fixture.InstanceIds[0].ToElementId());
                var marked = doc.GetElement(fixture.InstanceIds[1].ToElementId());
                FamilyInstance coded;
                using (var tx = new Transaction(doc, "Show missing codes and blank marks")) {
                    _ = tx.Start();
                    if (!symbol.IsActive)
                        symbol.Activate();
                    _ = symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.Set(TypeComment);
                    coded = doc.Create.NewFamilyInstance(new XYZ(20, 0, 0), symbol, (Level)doc.GetElement(blank.LevelId),
                        StructuralType.NonStructural);
                    _ = coded.get_Parameter(codeId)!.Set("F1");
                    _ = coded.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                    _ = blank.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                    _ = marked.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(mark);
                    _ = AddSchedulableField((ViewSchedule)doc.GetElement(before.ScheduleUniqueId), field);
                    Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
                }
                Assert.That(blank.get_Parameter(codeId), Is.Null);
                var entry = CollectEntry(doc, before.ScheduleId);
                var rows = BoundDataRows(entry);
                Assert.That(rows, Has.Count.EqualTo(3));
                foreach (var (owner, expectedMark, code) in new[] { (coded, "", "F1"), (blank, "", ""), (marked, mark, "") }) {
                    var row = rows.Single(item => item.Values.SequenceEqual(new[] { expectedMark, TypeComment, code }));
                    Assert.That(row.SubjectIds, Is.EqualTo(new[] { owner.Id.Value() }));
                    Assert.That(BindingFor(entry, row, "Mark").Targets.Single().UniqueId, Is.EqualTo(owner.UniqueId));
                }
            } finally {
                RevitFamilyFixtureHarness.CloseDocument(family);
            }
        });
    }

    [Test]
    public void An_unset_airflow_and_an_explicit_zero_bind_to_different_owners(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Unset Airflow", "UnsetAirflow", false, (doc, fixture, before) => {
            var flowId = Guid.NewGuid();
            var definition = RevitFamilyFixtureHarness.CreateSharedParameterDefinition(doc,
                new SharedDefinitionSpec("PE Flow", SpecTypeId.AirFlow, Guid: flowId));
            _ = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(doc, definition, true, GroupTypeId.Data,
                BuiltInCategory.OST_MechanicalEquipment);
            var unset = doc.GetElement(fixture.InstanceIds[0].ToElementId());
            var zero = doc.GetElement(fixture.InstanceIds[1].ToElementId());
            using (var tx = new Transaction(doc, "Set only the second airflow")) {
                _ = tx.Start();
                _ = unset.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                _ = zero.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                _ = zero.get_Parameter(flowId)!.Set(0.0);
                _ = AddSchedulableField((ViewSchedule)doc.GetElement(before.ScheduleUniqueId), "PE Flow");
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Assert.That(unset.get_Parameter(flowId)!.HasValue, Is.False);
            Assert.That(zero.get_Parameter(flowId)!.HasValue, Is.True);
            var entry = CollectEntry(doc, before.ScheduleId);
            var rows = BoundDataRows(entry);
            Assert.That(rows, Has.Count.EqualTo(2));
            var emptyRow = rows.Single(row => row.Values[2].Length == 0);
            var zeroRow = rows.Single(row => row.Values[2].Length != 0);
            Assert.That(BindingFor(entry, emptyRow, "PE Flow").Targets.Single().UniqueId, Is.EqualTo(unset.UniqueId));
            Assert.That(BindingFor(entry, zeroRow, "PE Flow").Targets.Single().UniqueId, Is.EqualTo(zero.UniqueId));
        });
    }

    [Test]
    public void Blank_marks_distinguish_owners_and_type_bindings_preview_full_reach(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Blank Marks", "BlankMarks", false, (doc, fixture, before) => {
            var blank = doc.GetElement(fixture.InstanceIds[1].ToElementId());
            var type = doc.GetElement(fixture.SymbolId.ToElementId());
            using (var tx = new Transaction(doc, "Blank mark and type manufacturer")) {
                _ = tx.Start();
                _ = blank.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                _ = type.get_Parameter(BuiltInParameter.ALL_MODEL_MANUFACTURER)!.Set("Factory");
                _ = AddSchedulableField((ViewSchedule)doc.GetElement(before.ScheduleUniqueId), "Manufacturer");
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, before.ScheduleId);
            var row = BoundDataRows(entry).Single(item => item.Values[0].Length == 0);
            Assert.That(BindingFor(entry, row, "Mark").Targets.Single().UniqueId, Is.EqualTo(blank.UniqueId));
            var owner = BindingFor(entry, row, "Manufacturer").Targets.Single();
            Assert.That(owner.UniqueId, Is.EqualTo(type.UniqueId));
            var preview = ParameterValueApplier.Apply(doc, new([new(owner.ElementId, owner.ParameterId, Value: "Other",
                Expected: owner, UniqueId: owner.UniqueId)], DryRun: true));
            Assert.That(preview.Results.Single().Ok, Is.True, preview.Results.Single().Error);
            Assert.That(preview.Types!.Single().AffectedCount, Is.EqualTo(2));
            Assert.That(preview.Types!.Single().PlacedUniqueIds, Is.EquivalentTo(fixture.InstanceIds.Select(id => doc.GetElement(id.ToElementId()).UniqueId)));
        });
    }

    [Test]
    public void Identical_room_rows_have_distinct_owners_and_write_to_the_reviewed_room(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            ViewSchedule schedule;
            var rooms = new List<Autodesk.Revit.DB.Architecture.Room>();
            using (var tx = new Transaction(doc, "Two rooms with identical labels")) {
                _ = tx.Start();
                foreach (var number in new[] { "102", "101" }) {
                    var room = doc.Create.NewRoom(doc.Phases.get_Item(doc.Phases.Size - 1));
                    room.Number = number;
                    room.Name = "Office";
                    rooms.Add(room);
                }
                schedule = ViewSchedule.CreateSchedule(doc, BuiltInCategory.OST_Rooms.ToElementId());
                schedule.Definition.IsItemized = true;
                _ = AddSchedulableField(schedule, "Name");
                var numberField = AddSchedulableField(schedule, "Number");
                numberField.IsHidden = true;
                schedule.Definition.AddSortGroupField(new ScheduleSortGroupField(numberField.FieldId));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, schedule.Id.Value());
            var rows = BoundDataRows(entry);
            Assert.That(rows, Has.Count.EqualTo(2));
            Assert.That(rows[0].Values, Is.EqualTo(rows[1].Values));
            var names = rows.Select(row => BindingFor(entry, row, "Name")).ToList();
            Assert.That(names.Select(binding => binding.Targets.Single().UniqueId), Is.EqualTo(rooms.AsEnumerable().Reverse().Select(room => room.UniqueId)));
            var write = doc.ApplyReviewedScheduleCells(new(entry.ScheduleId, entry.ScheduleUniqueId,
                rows.Select((row, i) => new ScheduleCellEdit(row.RowNumber, names[i].ColumnNumber, names[i], $"Office {i + 1}")).ToList()));
            Assert.That(write.AppliedParameterWrites, Is.EqualTo(2), string.Join(" / ", write.Results.Select(r => r.Error)));
            Assert.That(rooms.Select(room => room.get_Parameter(BuiltInParameter.ROOM_NAME)!.AsString()), Is.EqualTo(new[] { "Office 2", "Office 1" }));
            Assert.That(schedule.Definition.GetField(1).IsHidden, Is.True);
            TestContext.WriteLine($"Identical room rows edited {write.AppliedParameterWrites}/{rooms.Count}.");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void Identically_rounded_flows_resolve_to_independent_owners(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Rounded Flow", "RoundedFlow", false, (doc, fixture, before) => {
            var flowId = Guid.NewGuid();
            var definition = RevitFamilyFixtureHarness.CreateSharedParameterDefinition(doc,
                new SharedDefinitionSpec("PE Flow", SpecTypeId.AirFlow, "Schedules", "Flow proof", flowId));
            _ = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(doc, definition, true, GroupTypeId.Data, BuiltInCategory.OST_MechanicalEquipment);
            var schedule = (ViewSchedule)doc.GetElement(before.ScheduleUniqueId);
            var fans = fixture.InstanceIds.Select(id => doc.GetElement(id.ToElementId())).ToList();
            using (var tx = new Transaction(doc, "Two visually equal flows")) {
                _ = tx.Start();
                for (var i = 0; i < fans.Count; i++)
                    _ = fans[i].get_Parameter(flowId)!.Set(UnitUtils.ConvertToInternalUnits(500.01 + i * 0.01, UnitTypeId.CubicFeetPerMinute));
                schedule.Definition.RemoveField(0);
                AddSchedulableField(schedule, "PE Flow").SetFormatOptions(new FormatOptions(UnitTypeId.CubicFeetPerMinute) { Accuracy = 1 });
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, before.ScheduleId);
            var rows = BoundDataRows(entry);
            Assert.That(rows, Has.Count.EqualTo(2));
            Assert.That(rows[0].Values, Is.EqualTo(rows[1].Values));
            var targets = rows.Select(row => BindingFor(entry, row, "PE Flow").Targets.Single()).ToList();
            Assert.That(targets.Select(target => target.UniqueId), Is.EquivalentTo(fans.Select(fan => fan.UniqueId)));
            Assert.That(targets.Select(target => target.RawValue).Distinct().Count(), Is.EqualTo(2));
            var cell = BindingFor(entry, rows[0], "PE Flow");
            var result = doc.ApplyReviewedScheduleCells(new(entry.ScheduleId, entry.ScheduleUniqueId,
                [new(rows[0].RowNumber, cell.ColumnNumber, cell, "450", "CFM")]));
            Assert.That(result.AppliedParameterWrites, Is.EqualTo(1), result.Results.Single().Error);
            foreach (var fan in fans) {
                var value = UnitUtils.ConvertFromInternalUnits(fan.get_Parameter(flowId)!.AsDouble(), UnitTypeId.CubicFeetPerMinute);
                Assert.That(value, Is.EqualTo(fan.UniqueId == targets[0].UniqueId ? 450 : 500.01 + fans.IndexOf(fan) * 0.01).Within(1e-8));
            }
            Assert.That(schedule.Definition.GetFieldCount(), Is.EqualTo(2));
            using var reveal = new Transaction(doc, "Verify the native row order");
            _ = reveal.Start();
            _ = AddSchedulableField(schedule, "Mark");
            Assert.That(reveal.Commit(), Is.EqualTo(TransactionStatus.Committed));
            schedule.RefreshData();
            var body = schedule.GetTableData().GetSectionData(SectionType.Body);
            Assert.That(body.NumberOfColumns, Is.EqualTo(3));
            for (var i = 0; i < rows.Count; i++)
                Assert.That(schedule.GetCellText(SectionType.Body, rows[i].RowNumber, body.LastColumnNumber),
                    Is.EqualTo(doc.GetElement(targets[i].UniqueId).get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString()));

            using var group = new Transaction(doc, "Group by hidden mark beside rounded duplicates");
            _ = group.Start();
            var template = (FamilyInstance)fans[0];
            var third = doc.Create.NewFamilyInstance(new XYZ(30, 0, 0), template.Symbol, (Level)doc.GetElement(template.LevelId),
                StructuralType.NonStructural);
            _ = third.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("PE-C");
            _ = third.get_Parameter(flowId)!.Set(UnitUtils.ConvertToInternalUnits(500.03, UnitTypeId.CubicFeetPerMinute));
            var mark = schedule.Definition.GetField(2);
            mark.IsHidden = true;
            schedule.Definition.AddSortGroupField(new ScheduleSortGroupField(mark.FieldId));
            schedule.Definition.IsItemized = false;
            Assert.That(group.Commit(), Is.EqualTo(TransactionStatus.Committed));
            var grouped = CollectEntry(doc, before.ScheduleId);
            var control = BoundDataRows(grouped).Single();
            Assert.That(BindingFor(grouped, control, "PE Flow").Targets.Single().UniqueId, Is.EqualTo(targets[0].UniqueId));
            var ambiguous = grouped.Rows.Where(row => row.Kind == ScheduleRenderedRowKind.Data && row.SubjectIds.Count == 0).ToList();
            Assert.That(ambiguous, Has.Count.EqualTo(2));
            Assert.That(ambiguous[0].Values, Is.EqualTo(ambiguous[1].Values));
            foreach (var row in ambiguous)
                Assert.That(row.Bindings!.All(binding => binding.Blocker == ScheduleCellBindingBlocker.AmbiguousMembership), Is.True);
        });
    }

    [Test]
    public void A_locked_member_blocks_the_whole_grouped_cell_and_names_the_member(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Mixed Lock", "MixedLock", false, (doc, fixture, before) => {
            using (var tx = new Transaction(doc, "Lock two fans")) {
                _ = tx.Start();
                var group = doc.Create.NewGroup([fixture.InstanceIds[0].ToElementId()]);
                doc.Regenerate();
                _ = doc.Create.PlaceGroup(new XYZ(60, 0, 0), group.GroupType);
                _ = AddSchedulableField((ViewSchedule)doc.GetElement(before.ScheduleUniqueId), "Comments");
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, before.ScheduleId);
            var row = BoundDataRows(entry).Single();
            Assert.That(BindingFor(entry, row, "Mark").IsEditable, Is.True);
            var mark = BindingFor(entry, row, "Comments");
            Assert.That(mark.Targets.Count(target => target.IsReadOnly), Is.EqualTo(2));
            Assert.That(mark.IsEditable, Is.False);
            Assert.That(mark.Blocker, Is.EqualTo(ScheduleCellBindingBlocker.ReadOnlyParameter));
            var result = doc.ApplyReviewedScheduleCells(new(entry.ScheduleId, entry.ScheduleUniqueId,
                [new(row.RowNumber, mark.ColumnNumber, mark, "Must not write")]));
            Assert.That(result.AppliedParameterWrites, Is.Zero);
            Assert.That(result.Results.Single().Error, Does.Contain(fixture.InstanceIds[0].ToString()));
            Assert.That(mark.Targets.Select(target => doc.GetElement(target.UniqueId)
                .get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)!.AsString() ?? ""), Is.All.Empty);
        }, groupedRows: true);
    }

    [Test]
    public void Schedule_cell_bindings_expose_type_parameter_fanout_through_the_shared_type_element(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(
            uiApplication,
            "Binding Fanout Proof",
            nameof(this.Schedule_cell_bindings_expose_type_parameter_fanout_through_the_shared_type_element),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var dataRows = BoundDataRows(entry);
                Assert.That(dataRows, Has.Count.EqualTo(2));

                var markBindings = dataRows.Select(row => BindingFor(entry, row, "Mark")).ToList();
                var typeCommentBindings = dataRows.Select(row => BindingFor(entry, row, "Type Comments")).ToList();

                Assert.Multiple(() => {
                    Assert.That(markBindings.Select(binding => binding.TargetElementIds.Single()),
                        Is.EquivalentTo(fixture.InstanceIds));
                    foreach (var binding in markBindings) {
                        Assert.That(binding.IsTypeParameter, Is.False, binding.ToString());
                        Assert.That(binding.IsEditable, Is.True, binding.ToString());
                        Assert.That(binding.Targets, Has.Count.EqualTo(1));
                        Assert.That(binding.Targets[0].ParameterId, Is.Not.Zero);
                        Assert.That(binding.Targets[0].HasValue, Is.True);
                        var target = binding.Targets[0];
                        Assert.That(target.ElementLabel, Is.AnyOf(MarkA, MarkB));
                        Assert.That(target.UniqueId, Is.EqualTo(projectDocument.GetElement(target.ElementId.ToElementId()).UniqueId));
                        Assert.That(target.ParameterName, Is.EqualTo("Mark"));
                        Assert.That(target.Scope, Is.EqualTo("instance"));
                        Assert.That(target.DisplayValue, Is.EqualTo(target.RawValue));
                    }

                    Assert.That(typeCommentBindings.Select(binding => binding.TargetElementIds.Single()),
                        Is.All.EqualTo(fixture.SymbolId));
                    foreach (var binding in typeCommentBindings) {
                        Assert.That(binding.IsTypeParameter, Is.True, binding.ToString());
                        Assert.That(binding.IsEditable, Is.True, binding.ToString());
                        var target = binding.Targets.Single();
                        Assert.That(target.ElementLabel, Is.Not.Null.And.Not.Empty);
                        Assert.That(target.UniqueId, Is.EqualTo(projectDocument.GetElement(fixture.SymbolId.ToElementId()).UniqueId));
                        Assert.That(target.ParameterName, Is.EqualTo("Type Comments"));
                        Assert.That(target.Scope, Is.EqualTo("type"));
                        Assert.That(target.DisplayValue, Is.EqualTo(TypeComment));
                    }

                    var instance = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId());
                    var markParameter = instance.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!;
                    Assert.That(markParameter.IsReadOnly, Is.False);
                    Assert.That(markParameter.UserModifiable, Is.False,
                        "UserModifiable now reports true for Mark — the resolver could re-add it to the editability gate.");
                });
                var reviewed = markBindings[0] with {
                    Targets = markBindings[0].Targets.Select(target => target with {
                        ElementLabel = "old label", DisplayValue = "old display"
                    }).ToList()
                };
                var plan = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(dataRows[0].RowNumber, reviewed.ColumnNumber, reviewed, "PE-REVIEW-AFTER")], DryRun: true));
                var after = CollectEntry(projectDocument, entry.ScheduleId);
                var settings = RevitDataJson.CreateSerializerSettings();
                settings.DefaultValueHandling = DefaultValueHandling.Include;
                settings.NullValueHandling = NullValueHandling.Include;
                var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("ScheduleReviewIdentity");
                var evidence = Path.Combine(output, "native-review.json");
                File.WriteAllText(evidence, JsonConvert.SerializeObject(new {
                    before = entry, response = plan, after
                }, Formatting.Indented, settings));
                TestContext.WriteLine($"Schedule review native evidence: {evidence}");
                Assert.That(JsonConvert.SerializeObject(after, settings), Is.EqualTo(JsonConvert.SerializeObject(entry, settings)),
                    "DryRun must leave independently recollected native values and bindings unchanged.");
                Assert.That(plan.Results.Single().Ok, Is.True);
                Assert.That(plan.Results.Single().CurrentBinding!.Targets.Single().ElementLabel, Is.AnyOf(MarkA, MarkB));
                Assert.That(plan.Results.Single().ParameterResults.Single().ParsedRaw, Is.EqualTo("PE-REVIEW-AFTER"));
                Assert.That(plan.AppliedParameterWrites, Is.Zero);
            });
    }

    [Test]
    public void Reviewed_schedule_cells_apply_instance_and_coalesced_type_edits_and_refuse_conflicts(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(uiApplication, "Reviewed Apply Proof",
            nameof(this.Reviewed_schedule_cells_apply_instance_and_coalesced_type_edits_and_refuse_conflicts),
            includeCombinedAndCount: true,
            (projectDocument, _, entry) => {
                ScheduleCellApplyData Apply(ScheduleCellApplyRequest request, CancellationToken cancellation = default) {
                    var response = projectDocument.ApplyReviewedScheduleCells(request, cancellation);
                    RecordNative("schedule.cells.apply", request, response, projectDocument);
                    return response;
                }
                var rows = BoundDataRows(entry);
                var mark = BindingFor(entry, rows[0], "Mark");
                var typeA = BindingFor(entry, rows[0], "Type Comments");
                var typeB = BindingFor(entry, rows[1], "Type Comments");
                var identical = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId, [
                        new(rows[0].RowNumber, typeA.ColumnNumber, typeA, "TC-SHARED"),
                        new(rows[1].RowNumber, typeB.ColumnNumber, typeB, "TC-SHARED")
                    ]));
                Assert.Multiple(() => {
                    Assert.That(identical.AppliedCells, Is.EqualTo(2));
                    Assert.That(identical.AppliedParameterWrites, Is.EqualTo(1));
                });

                var afterShared = CollectEntry(projectDocument, entry.ScheduleId);
                var afterRows = BoundDataRows(afterShared);
                var changedMark = BindingFor(afterShared, afterRows[0], "Mark");
                var instance = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(afterRows[0].RowNumber, changedMark.ColumnNumber, changedMark, "PE-INSTANCE")]));
                Assert.Multiple(() => {
                    Assert.That(instance.AppliedParameterWrites, Is.EqualTo(1));
                    Assert.That(projectDocument.GetElement(changedMark.Targets.Single().ElementId.ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString(), Is.EqualTo("PE-INSTANCE"));
                });

                var conflictEntry = CollectEntry(projectDocument, entry.ScheduleId);
                var conflictRows = BoundDataRows(conflictEntry);
                var conflictA = BindingFor(conflictEntry, conflictRows[0], "Type Comments");
                var conflictB = BindingFor(conflictEntry, conflictRows[1], "Type Comments");
                var conflict = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId, [
                        new(conflictRows[0].RowNumber, conflictA.ColumnNumber, conflictA, "TC-A"),
                        new(conflictRows[1].RowNumber, conflictB.ColumnNumber, conflictB, "TC-B")
                    ]));
                Assert.Multiple(() => {
                    Assert.That(conflict.AppliedParameterWrites, Is.Zero);
                    Assert.That(conflict.Results, Has.All.Property(nameof(ScheduleCellEditResult.Ok)).False);
                    Assert.That(projectDocument.GetElement(conflictA.Targets.Single().ElementId.ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(), Is.EqualTo("TC-SHARED"));
                });

                var blocked = BindingFor(entry, rows[0], "Count");
                var blockedResult = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(rows[0].RowNumber, blocked.ColumnNumber, blocked, "9")]));
                Assert.That(blockedResult.Results.Single().Error, Does.Contain("unavailable"));

                var missing = mark with { Targets = [] };
                var missingResult = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(rows[0].RowNumber, mark.ColumnNumber, missing, "NOPE")]));
                Assert.That(missingResult.Results.Single().Error, Does.Contain("missing canonical target evidence"));
                Assert.That(missingResult.Results.Single().Code, Is.EqualTo(EditRefusalCode.TargetEvidenceMissing));

                var wrongParameterId = typeA.Targets.Single().ParameterId;
                var invalidExactId = mark with {
                    ParameterId = wrongParameterId,
                    Targets = [mark.Targets.Single() with { ParameterId = wrongParameterId }]
                };
                var invalidIdResult = Apply(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(rows[0].RowNumber, mark.ColumnNumber, invalidExactId, "NO-FUZZY-FALLBACK")]));
                Assert.That(invalidIdResult.Results.Single().Error, Does.Contain("stale"));
                Assert.That(invalidIdResult.Results.Single().Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale), "the web keys stale on the code");

                var beforeCancel = projectDocument.GetElement(mark.Targets.Single().ElementId.ToElementId())
                    .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString();
                using var cancellation = new CancellationTokenSource();
                cancellation.Cancel();
                Assert.Throws<OperationCanceledException>(() => Apply(
                    new ScheduleCellApplyRequest(entry.ScheduleId, entry.ScheduleUniqueId,
                        [new(rows[0].RowNumber, mark.ColumnNumber, mark, "NO-CANCEL-WRITE")]), cancellation.Token));
                Assert.That(projectDocument.GetElement(mark.Targets.Single().ElementId.ToElementId())
                    .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString(), Is.EqualTo(beforeCancel));
                if (Environment.GetEnvironmentVariable("PE_NATIVE_FIXTURE_OUTPUT") is not null) {
                    using var extra = new Transaction(projectDocument, "Capture changed native catalogue");
                    extra.Start();
                    var added = ViewSchedule.CreateSchedule(projectDocument, BuiltInCategory.OST_MechanicalEquipment.ToElementId());
                    added.Name = "Recorded catalogue addition";
                    Assert.That(extra.Commit(), Is.EqualTo(TransactionStatus.Committed));
                    RecordNative("revit.catalog.schedules", new ScheduleCatalogRequest(),
                        ScheduleCatalogCollector.Collect(projectDocument), projectDocument);
                }
            });
    }

    [Test]
    public void Reviewed_schedule_cell_requested_beyond_default_projection_budget_is_applied(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(uiApplication, "Reviewed Beyond 25 Proof",
            nameof(this.Reviewed_schedule_cell_requested_beyond_default_projection_budget_is_applied),
            includeCombinedAndCount: false,
            (projectDocument, _, entry) => {
                var beyondBudgetRows = BoundDataRows(entry).Where(item => item.RowNumber > 25).ToList();
                Assert.That(beyondBudgetRows, Has.Count.GreaterThanOrEqualTo(1));
                var row = beyondBudgetRows.Last();
                var binding = BindingFor(entry, row, "Mark");
                var result = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(row.RowNumber, binding.ColumnNumber, binding, "PE-BEYOND-25")]));
                Assert.Multiple(() => {
                    Assert.That(result.AppliedParameterWrites, Is.EqualTo(1));
                    Assert.That(projectDocument.GetElement(binding.Targets.Single().ElementId.ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString(), Is.EqualTo("PE-BEYOND-25"));
                });
            }, instanceCount: 30, collectionRowBudget: 40);
    }

    [Test]
    public void Reviewed_schedule_cell_refuses_when_a_nonfirst_native_target_changed(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(uiApplication, "Reviewed Mixed Stale Proof",
            nameof(this.Reviewed_schedule_cell_refuses_when_a_nonfirst_native_target_changed),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var row = BoundDataRows(entry).Single();
                var binding = BindingFor(entry, row, "Mark");
                var typeComments = BindingFor(entry, row, "Type Comments");
                Assert.Multiple(() => {
                    Assert.That(binding.Targets, Has.Count.EqualTo(2));
                    Assert.That(binding.HasMixedValues, Is.True);
                    Assert.That(binding.Targets.Select(target => target.RawValue),
                        Is.EquivalentTo(new[] { MarkA, MarkB }));
                });
                var firstRawValue = binding.RawValue;
                var dryRun = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [
                        new(row.RowNumber, typeComments.ColumnNumber, typeComments, "TC-DRY-FIRST"),
                        new(row.RowNumber, binding.ColumnNumber, binding, "PE-DRY-MULTI")
                    ], DryRun: true));
                Assert.That(dryRun.Results[1].ParameterResults.Select(result => result.Index),
                    Is.EqualTo(new[] { 0, 1 }), "nested indices must map to this cell's Targets positions");
                using (var transaction = new Transaction(projectDocument, "Change nonfirst reviewed target")) {
                    _ = transaction.Start();
                    _ = projectDocument.GetElement(binding.Targets[1].ElementId.ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("PE-STALE-SECOND");
                    _ = transaction.Commit();
                }

                var result = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId,
                    [new(row.RowNumber, binding.ColumnNumber, binding, "MUST-NOT-WRITE")]));
                var current = result.Results.Single().CurrentBinding;
                Assert.Multiple(() => {
                    Assert.That(result.AppliedParameterWrites, Is.Zero);
                    Assert.That(result.Results.Single().Error, Does.Contain("stale"));
                    Assert.That((result.Results.Single().Code, result.Results.Single().CauseCode),
                        Is.EqualTo(((EditRefusalCode?)EditRefusalCode.AdmissionGroupRefused, (EditRefusalCode?)EditRefusalCode.TargetEvidenceStale)));
                    Assert.That(result.Results.Single().ParameterResults.Select(leaf => leaf.Code),
                        Is.EqualTo(new EditRefusalCode?[] { EditRefusalCode.AdmissionGroupRefused, EditRefusalCode.TargetEvidenceStale }));
                    Assert.That(current, Is.Not.Null);
                    Assert.That(current!.HasMixedValues, Is.True);
                    Assert.That(current.RawValue, Is.EqualTo(firstRawValue));
                    Assert.That(current.Targets[0], Is.EqualTo(binding.Targets[0]));
                    Assert.That(current.Targets[1], Is.Not.EqualTo(binding.Targets[1]));
                    Assert.That(projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString(), Is.EqualTo(MarkA));
                    Assert.That(projectDocument.GetElement(fixture.InstanceIds[1].ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString(), Is.EqualTo("PE-STALE-SECOND"));
                });
            }, groupedRows: true);
    }

    [Test]
    public void A_schedule_cell_revit_rejects_at_commit_changes_nothing_and_says_why(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Rejected Cell Proof",
            nameof(this.A_schedule_cell_revit_rejects_at_commit_changes_nothing_and_says_why),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var row = BoundDataRows(entry)[0];
                var mark = BindingFor(entry, row, "Mark");
                var error = Autodesk.Revit.ApplicationServices.Application.GetFailureDefinitionRegistry().ListAllFailureDefinitions()
                    .First(definition => definition.GetSeverity() == FailureSeverity.Error
                        && definition.IsResolutionApplicable(FailureResolutionType.DeleteElements));
                var updater = new RejectingUpdater(uiApplication.ActiveAddInId, error.GetId());
                UpdaterRegistry.RegisterUpdater(updater, projectDocument, true);
                try {
                    UpdaterRegistry.AddTrigger(updater.GetUpdaterId(), projectDocument,
                        new ElementCategoryFilter(BuiltInCategory.OST_MechanicalEquipment),
                        Element.GetChangeTypeParameter(new ElementId(BuiltInParameter.ALL_MODEL_MARK)));
                    var result = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                        entry.ScheduleId, entry.ScheduleUniqueId,
                        [new(row.RowNumber, mark.ColumnNumber, mark, "MUST-NOT-STAY")]));
                    var cell = result.Results.Single();
                    Assert.Multiple(() => {
                        Assert.That(updater.Posted, Is.True, "the failure must reach the applier's own transaction");
                        Assert.That(fixture.InstanceIds.Select(id => projectDocument.GetElement(id.ToElementId())
                            ?.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString()), Is.EqualTo(new[] { MarkA, MarkB }));
                        Assert.That((result.AppliedCells, result.AppliedParameterWrites, cell.Ok), Is.EqualTo((0, 0, false)));
                        Assert.That(cell.ParameterResults.Select(leaf => leaf.Ok), Is.All.False);
                        Assert.That(cell.Error, Does.Contain("did not commit").And.Contain(error.GetDescriptionText()));
                        Assert.That(result.Diagnostics.Any(issue => issue.Severity == RevitDataIssueSeverity.Error
                            && issue.Message.Contains(mark.Targets.Single().UniqueId!, StringComparison.Ordinal)), Is.True);
                    });
                } finally {
                    UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId(), projectDocument);
                }
            });
    }

    [Test]
    public void Identical_itemized_rows_refuse_both_instance_and_shared_type_writes(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Identical Rows Proof",
            nameof(this.Identical_itemized_rows_refuse_both_instance_and_shared_type_writes),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                SetMarks(projectDocument, fixture, "PE-TWIN");
                var twins = CollectEntry(projectDocument, entry.ScheduleId);
                var row = twins.Rows.First(item => item.Kind == ScheduleRenderedRowKind.Data);
                var mark = BindingFor(twins, row, "Mark");
                var type = BindingFor(twins, row, "Type Comments");
                Assert.That(row.SubjectIds, Is.Empty);
                Assert.That(mark.Targets, Is.Empty);
                Assert.That(type.Targets, Is.Empty);
                Assert.That(type.Blocker, Is.EqualTo(ScheduleCellBindingBlocker.AmbiguousMembership));
                Assert.That(mark.IsEditable, Is.False);
                var result = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId, [
                        new(row.RowNumber, mark.ColumnNumber, mark, "MUST-NOT-WRITE"),
                        new(row.RowNumber, type.ColumnNumber, type, "TC-TWIN")
                    ]));
                Assert.Multiple(() => {
                    Assert.That(result.Results.Select(cell => cell.Ok), Is.EqualTo(new[] { false, false }));
                    Assert.That(result.Results.Select(cell => cell.Error), Is.All.Contains("uniquely identify"));
                    Assert.That(result.Results[0].Code, Is.EqualTo(EditRefusalCode.ReadOnly));
                    Assert.That(Marks(projectDocument, fixture), Is.All.EqualTo("PE-TWIN"));
                    Assert.That(projectDocument.GetElement(fixture.SymbolId.ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(), Is.EqualTo(TypeComment));
                });
            });
    }

    [Test]
    public void Hidden_mark_proves_one_owner_beside_two_blank_marks(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Partial identity", "PartialIdentity", false, (doc, fixture, before) => {
            var schedule = (ViewSchedule)doc.GetElement(before.ScheduleUniqueId);
            using (var tx = new Transaction(doc, "Hide partly blank marks")) {
                _ = tx.Start();
                foreach (var id in fixture.InstanceIds.Skip(1))
                    _ = doc.GetElement(id.ToElementId()).get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("");
                schedule.Definition.GetField(0).IsHidden = true;
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, before.ScheduleId);
            var control = BoundDataRows(entry).Single();
            Assert.That(control.SubjectIds, Is.EqualTo(fixture.InstanceIds.Take(1)));
            Assert.That(BindingFor(entry, control, "Type Comments").IsEditable, Is.True);
            var locked = entry.Rows.Where(row => row.Kind == ScheduleRenderedRowKind.Data && row.SubjectIds.Count == 0).ToList();
            Assert.That(locked, Has.Count.EqualTo(2));
            foreach (var row in locked)
                Assert.That(BindingFor(entry, row, "Type Comments").Blocker, Is.EqualTo(ScheduleCellBindingBlocker.AmbiguousMembership));
        }, instanceCount: 3);
    }

    [Test]
    public void Space_comments_cannot_bind_to_equipment_comments(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Related comments", "RelatedComments", false, (doc, fixture, before) => {
            var schedule = (ViewSchedule)doc.GetElement(before.ScheduleUniqueId);
            var comments = BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS;
            using (var tx = new Transaction(doc, "Show equipment and space comments")) {
                _ = tx.Start();
                foreach (var id in fixture.InstanceIds)
                    _ = doc.GetElement(id.ToElementId()).get_Parameter(comments)!.Set("Equipment only");
                foreach (var kind in new[] { ScheduleFieldType.Instance, ScheduleFieldType.Space })
                    _ = schedule.Definition.AddField(kind, ((long)comments).ToElementId());
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var entry = CollectEntry(doc, before.ScheduleId);
            var rows = BoundDataRows(entry);
            Assert.That(rows, Has.Count.EqualTo(2));
            foreach (var row in rows) {
                Assert.That(row.Bindings![2].IsEditable, Is.True);
                var related = row.Bindings[3];
                Assert.That(related.Blocker, Is.EqualTo(ScheduleCellBindingBlocker.RelatedElementField));
                Assert.That(related.BlockerReason, Does.Contain("Space"));
                Assert.That(related.Targets, Is.Empty);
                Assert.That(row.Values[3], Is.Not.EqualTo("Equipment only"));
            }
        });
    }

    [Test]
    public void A_grouped_row_still_writes_every_element_it_covers(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Grouped Row Write Proof",
            nameof(this.A_grouped_row_still_writes_every_element_it_covers),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var row = BoundDataRows(entry).Single();
                var mark = BindingFor(entry, row, "Mark");
                var result = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId, [new(row.RowNumber, mark.ColumnNumber, mark, "PE-GROUP")]));
                Assert.Multiple(() => {
                    Assert.That(result.Results.Single().Ok, Is.True, result.Results.Single().Error);
                    Assert.That((result.AppliedCells, result.AppliedParameterWrites), Is.EqualTo((1, 2)));
                    Assert.That(Marks(projectDocument, fixture), Is.All.EqualTo("PE-GROUP"));
                });
            }, groupedRows: true);
    }

    [Test]
    public void Shared_write_f_reports_what_revit_kept_for_every_element_of_a_grouped_cell(UIApplication uiApplication) {
        RunWithBoundSchedule(uiApplication, "Grouped Kept Proof",
            nameof(this.Shared_write_f_reports_what_revit_kept_for_every_element_of_a_grouped_cell),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var row = BoundDataRows(entry).Single();
                var mark = BindingFor(entry, row, "Mark");
                var leaves = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                    entry.ScheduleId, entry.ScheduleUniqueId, [new(row.RowNumber, mark.ColumnNumber, mark, "PE-GROUP")]))
                    .Results.Single().ParameterResults;
                Assert.Multiple(() => {
                    Assert.That(leaves.Select(leaf => leaf.Kept!.UniqueId), Is.EquivalentTo(
                        fixture.InstanceIds.Select(id => projectDocument.GetElement(id.ToElementId()).UniqueId)));
                    Assert.That(leaves.Select(leaf => leaf.Kept!.RawValue), Is.All.EqualTo("PE-GROUP"));
                    Assert.That(leaves.Select(leaf => leaf.Current!.RawValue), Is.EquivalentTo(new[] { MarkA, MarkB }));
                    Assert.That(leaves.Select(leaf => leaf.CanPutBack), Is.All.True);
                });
            }, groupedRows: true);
    }

    private static void SetMarks(Document document, BindingFixture fixture, string value) {
        using var transaction = new Transaction(document, "Set marks");
        _ = transaction.Start();
        foreach (var id in fixture.InstanceIds)
            _ = document.GetElement(id.ToElementId()).get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(value);
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }

    private static IEnumerable<string?> Marks(Document document, BindingFixture fixture) =>
        fixture.InstanceIds.Select(id => document.GetElement(id.ToElementId())?.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString()).ToList();

    private sealed class RejectingUpdater(AddInId addIn, FailureDefinitionId failure) : IUpdater {
        private readonly UpdaterId _id = new(addIn, Guid.NewGuid());
        public bool Posted { get; private set; }

        public void Execute(UpdaterData data) {
            foreach (var id in data.GetModifiedElementIds()) {
                var message = new FailureMessage(failure);
                _ = message.SetFailingElement(id);
                message.AddResolution(FailureResolutionType.DeleteElements, DeleteElements.Create(data.GetDocument(), id));
                _ = data.GetDocument().PostFailure(message);
                this.Posted = true;
            }
        }

        public UpdaterId GetUpdaterId() => this._id;
        public ChangePriority GetChangePriority() => ChangePriority.Annotations;
        public string GetUpdaterName() => "Pe rejecting proof updater";
        public string GetAdditionalInformation() => "Posts one error on every changed mark.";
    }

    [Test]
    public void Schedule_cell_bindings_block_columns_revit_itself_cannot_edit(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(
            uiApplication,
            "Binding Blocker Proof",
            nameof(this.Schedule_cell_bindings_block_columns_revit_itself_cannot_edit),
            includeCombinedAndCount: true,
            (projectDocument, fixture, entry) => {
                var dataRows = BoundDataRows(entry);
                Assert.That(dataRows, Has.Count.EqualTo(2));

                var row = dataRows[0];
                var combinedColumn = entry.Columns.Single(column => column.IsCombinedParameter);
                var countColumn = entry.Columns.Single(column =>
                    string.Equals(column.FieldName, "Count", StringComparison.OrdinalIgnoreCase));
                var combinedBinding = row.Bindings!.Single(binding => binding.ColumnNumber == combinedColumn.ColumnNumber);
                var countBinding = row.Bindings!.Single(binding => binding.ColumnNumber == countColumn.ColumnNumber);
                var combinedCellText = row.Values[entry.Columns.IndexOf(combinedColumn)];
                var countCellText = row.Values[entry.Columns.IndexOf(countColumn)];

                Assert.Multiple(() => {
                    Assert.That(combinedCellText, Is.Not.Empty);
                    Assert.That(combinedBinding.IsEditable, Is.False);
                    Assert.That(combinedBinding.Blocker, Is.EqualTo(ScheduleCellBindingBlocker.CombinedParameterField));
                    Assert.That(combinedBinding.TargetElementIds, Is.Empty);

                    Assert.That(countCellText, Is.Not.Empty);
                    Assert.That(countBinding.IsEditable, Is.False);
                    Assert.That(countBinding.Blocker, Is.Not.EqualTo(ScheduleCellBindingBlocker.None));
                });
            });
    }

    [Test]
    public void Schedule_cell_binding_display_values_match_rendered_cell_text_for_standard_columns(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(
            uiApplication,
            "Binding Parity Proof",
            nameof(this.Schedule_cell_binding_display_values_match_rendered_cell_text_for_standard_columns),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var dataRows = BoundDataRows(entry);
                Assert.That(dataRows, Has.Count.EqualTo(2));

                Assert.Multiple(() => {
                    foreach (var row in dataRows) {
                        foreach (var fieldName in new[] { "Mark", "Type Comments" }) {
                            var column = ColumnFor(entry, fieldName);
                            var binding = row.Bindings!.Single(item => item.ColumnNumber == column.ColumnNumber);
                            var cellText = row.Values[entry.Columns.IndexOf(column)].Trim();
                            Assert.That(binding.DisplayValue?.Trim(), Is.EqualTo(cellText),
                                $"{fieldName} row {row.RowNumber}");
                            Assert.That(binding.RawValue, Is.EqualTo(binding.DisplayValue),
                                $"{fieldName} row {row.RowNumber} (string storage: raw == display)");
                        }
                    }
                });
            });
    }

    [Test]
    public void Schedule_cell_binding_writes_change_the_rendered_grid(
        UIApplication uiApplication
    ) {
        RunWithBoundSchedule(
            uiApplication,
            "Binding Write-Back Proof",
            nameof(this.Schedule_cell_binding_writes_change_the_rendered_grid),
            includeCombinedAndCount: false,
            (projectDocument, fixture, entry) => {
                var dataRows = BoundDataRows(entry);
                var markRow = dataRows.Single(row =>
                    row.Values[entry.Columns.IndexOf(ColumnFor(entry, "Mark"))].Trim() == MarkA);
                var markBinding = BindingFor(entry, markRow, "Mark");
                var typeCommentBinding = BindingFor(entry, markRow, "Type Comments");

                using (var transaction = new Transaction(projectDocument, "Apply cell binding edits")) {
                    _ = transaction.Start();
                    SetThroughBinding(projectDocument, markBinding, "PE-EDITED");
                    SetThroughBinding(projectDocument, typeCommentBinding, "TC-EDITED");
                    _ = transaction.Commit();
                }

                var after = CollectEntry(projectDocument, entry.ScheduleId);
                var afterRows = BoundDataRows(after);
                var markIndex = after.Columns.IndexOf(ColumnFor(after, "Mark"));
                var typeCommentIndex = after.Columns.IndexOf(ColumnFor(after, "Type Comments"));

                Assert.Multiple(() => {
                    Assert.That(afterRows.Select(row => row.Values[markIndex].Trim()),
                        Is.EquivalentTo(new[] { "PE-EDITED", MarkB }));
                    Assert.That(afterRows.Select(row => row.Values[typeCommentIndex].Trim()),
                        Is.All.EqualTo("TC-EDITED"));
                });
            });
    }

    [Test]
    public void Schedule_cell_binding_display_unit_is_the_unit_the_column_renders(
        UIApplication uiApplication
    ) {
        const string overrideName = "_PE_Proof_AirFlowOverride";
        const string defaultName = "_PE_Proof_AirFlowDefault";
        var application = uiApplication.Application;
        var outputDirectory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(
            nameof(this.Schedule_cell_binding_display_unit_is_the_unit_the_column_renders));
        var projectDocument = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        var familyDocument = RevitFamilyFixtureHarness.CreateFamilyDocument(
            application, BuiltInCategory.OST_MechanicalEquipment, FamilyName);

        try {
            using (var transaction = new Transaction(familyDocument, "Seed mechanical equipment family")) {
                _ = transaction.Start();
                _ = RevitFamilyFixtureHarness.EnsureFamilyType(familyDocument, "Primary");
                _ = transaction.Commit();
            }

            var familyPath = RevitFamilyFixtureHarness.SaveDocumentCopy(familyDocument, outputDirectory, "bind-display-unit");
            var loadedFamily = RevitFamilyFixtureHarness.LoadFamilyIntoProject(application, projectDocument, familyPath);
            foreach (var name in new[] { overrideName, defaultName }) {
                var definition = RevitFamilyFixtureHarness.CreateSharedParameterDefinition(projectDocument,
                    new SharedDefinitionSpec(name, SpecTypeId.AirFlow, "Schedules", "Display unit proof.", Guid.NewGuid()));
                _ = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(
                    projectDocument, definition, true, GroupTypeId.Data, BuiltInCategory.OST_MechanicalEquipment);
            }

            var cfm = WithFirstSymbol(new FormatOptions(UnitTypeId.CubicFeetPerMinute));
            var litersPerSecond = WithFirstSymbol(new FormatOptions(UnitTypeId.LitersPerSecond));
            ViewSchedule schedule;
            using (var transaction = new Transaction(projectDocument, "Create display unit schedule")) {
                _ = transaction.Start();
                var units = projectDocument.GetUnits();
                units.SetFormatOptions(SpecTypeId.AirFlow, litersPerSecond);
                projectDocument.SetUnits(units);

                var symbol = (FamilySymbol)projectDocument.GetElement(loadedFamily!.GetFamilySymbolIds().First());
                if (!symbol.IsActive)
                    symbol.Activate();
                var level = new FilteredElementCollector(projectDocument).OfClass(typeof(Level)).Cast<Level>()
                    .OrderBy(item => item.Elevation).First();
                var instance = projectDocument.Create.NewFamilyInstance(XYZ.Zero, symbol, level, StructuralType.NonStructural);
                _ = instance.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(MarkA);

                schedule = ViewSchedule.CreateSchedule(projectDocument, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
                schedule.Name = "Binding Display Unit Proof";
                schedule.Definition.IsItemized = true;
                _ = AddSchedulableField(schedule, "Mark");
                AddSchedulableField(schedule, overrideName).SetFormatOptions(cfm);
                _ = AddSchedulableField(schedule, defaultName);
                _ = transaction.Commit();
            }

            var entry = CollectEntry(projectDocument, schedule.Id.Value());
            var row = BoundDataRows(entry).Single();
            var overridden = BindingFor(entry, row, overrideName);
            var byDocument = BindingFor(entry, row, defaultName);
            Assert.Multiple(() => {
                AssertDisplayUnit(overridden.DisplayUnit, cfm);
                AssertDisplayUnit(byDocument.DisplayUnit, litersPerSecond);
                Assert.That(BindingFor(entry, row, "Mark").DisplayUnit, Is.Null, "a text field has no display unit");
            });

            var staged = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                entry.ScheduleId, entry.ScheduleUniqueId,
                [new(row.RowNumber, overridden.ColumnNumber, overridden, "300", overridden.DisplayUnit!.Symbol)], DryRun: true));
            var bare = projectDocument.ApplyReviewedScheduleCells(new ScheduleCellApplyRequest(
                entry.ScheduleId, entry.ScheduleUniqueId,
                [new(row.RowNumber, overridden.ColumnNumber, overridden, "300")], DryRun: true));
            Assert.Multiple(() => {
                Assert.That(staged.Results.Single().Ok, Is.True, staged.Results.Single().Error);
                Assert.That(bare.Results.Single().Ok, Is.False);
                Assert.That(bare.Results.Single().Error, Does.Contain("ambiguous"));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            RevitFamilyFixtureHarness.CloseDocument(projectDocument);
        }
    }

    private static FormatOptions WithFirstSymbol(FormatOptions options) {
        var symbol = FormatOptions.GetValidSymbols(options.GetUnitTypeId()).First(item => !item.Empty());
        options.SetSymbolTypeId(symbol);
        return options;
    }

    private static void AssertDisplayUnit(MeasuredDisplayUnit? actual, FormatOptions expected) {
        Assert.That(actual, Is.Not.Null);
        Assert.That(actual!.SpecTypeId, Is.EqualTo(SpecTypeId.AirFlow.TypeId));
        Assert.That(actual.TypeId, Is.EqualTo(expected.GetUnitTypeId().TypeId));
        Assert.That(actual.Symbol, Is.EqualTo(LabelUtils.GetLabelForSymbol(expected.GetSymbolTypeId())));
        foreach (var spelling in new[] { actual.TypeId, actual.Label, actual.Symbol! })
            Assert.That(ParameterUnitResolver.Resolve(spelling, SpecTypeId.AirFlow).TypeId, Is.EqualTo(actual.TypeId), spelling);
    }

    private static void SetThroughBinding(Document doc, ScheduleCellBinding binding, string value) {
        var target = doc.GetElement(binding.TargetElementIds.Single().ToElementId());
        var parameter = target.Parameters
            .Cast<Parameter>()
            .Single(item => item.Id.Value() == binding.ParameterId);
        Assert.That(parameter.IsReadOnly, Is.False);
        _ = parameter.Set(value);
    }

    private static List<ScheduleRenderedRow> BoundDataRows(ScheduleRenderedScheduleEntry entry) =>
        entry.Rows
            .Where(row => row.Kind == ScheduleRenderedRowKind.Data
                && row.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.Bound)
            .ToList();

    private static ScheduleRenderedColumn ColumnFor(ScheduleRenderedScheduleEntry entry, string fieldName) =>
        entry.Columns.Single(column =>
            string.Equals(column.FieldName, fieldName, StringComparison.OrdinalIgnoreCase));

    private static ScheduleCellBinding BindingFor(
        ScheduleRenderedScheduleEntry entry,
        ScheduleRenderedRow row,
        string fieldName
    ) {
        Assert.That(row.Bindings, Is.Not.Null, $"row {row.RowNumber} has no bindings");
        return row.Bindings!.Single(binding => binding.ColumnNumber == ColumnFor(entry, fieldName).ColumnNumber);
    }

    private static int recordingSequence;
    private static void RecordNative(string operation, object request, object response, Document document) {
        var output = Environment.GetEnvironmentVariable("PE_NATIVE_FIXTURE_OUTPUT");
        if (output is null) return;
        Directory.CreateDirectory(output);
        if (string.IsNullOrEmpty(document.PathName))
            _ = RevitFamilyFixtureHarness.SaveDocumentCopy(document, output, "native-schedule-model");
        var settings = RevitDataJson.CreateSerializerSettings();
        settings.DefaultValueHandling = DefaultValueHandling.Include;
        settings.NullValueHandling = NullValueHandling.Include;
        var file = Path.Combine(output, $"schedule-{Interlocked.Increment(ref recordingSequence):D2}-{operation}.json");
        File.WriteAllText(file, JsonConvert.SerializeObject(new {
            operation, request, response, modelCopy = document.PathName, date = DateTime.UtcNow.ToString("O")
        }, Formatting.Indented, settings));
        TestContext.WriteLine($"Native fixture: {file}");
    }

    private static ScheduleRenderedScheduleEntry CollectEntry(Document projectDocument, long scheduleId, int rowBudget = 25) {
        var query = new ScheduleQuery {
            Kind = ScheduleQueryKind.ScheduleReferences,
            ScheduleIds = [scheduleId],
            Projection = new ScheduleQueryProjection { View = RevitDataResultView.Full, IncludeBindings = true },
            Budget = new RevitDataOutputBudget { MaxRowsPerEntry = rowBudget }
        };
        var data = ScheduleQueryCollector.Collect(projectDocument, query);
        RecordNative("revit.detail.schedules", new ScheduleQueryRequest(query), data, projectDocument);
        RecordNative("revit.catalog.schedules", new ScheduleCatalogRequest(), ScheduleCatalogCollector.Collect(projectDocument), projectDocument);
        Assert.That(data.Entries, Has.Count.EqualTo(1), string.Join(" / ", data.Issues.Select(issue => issue.Message)));
        return data.Entries.Single();
    }

    private sealed record BindingFixture(
        long SymbolId,
        List<long> InstanceIds
    );

    private static void RunWithBoundSchedule(
        UIApplication uiApplication,
        string scheduleName,
        string testName,
        bool includeCombinedAndCount,
        Action<Document, BindingFixture, ScheduleRenderedScheduleEntry> assert,
        int instanceCount = 2,
        int collectionRowBudget = 25,
        bool groupedRows = false
    ) {
        var application = uiApplication.Application;
        var outputDirectory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(testName);
        var projectDocument = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        var familyDocument = RevitFamilyFixtureHarness.CreateFamilyDocument(
            application,
            BuiltInCategory.OST_MechanicalEquipment,
            FamilyName
        );

        try {
            using (var transaction = new Transaction(familyDocument, "Seed mechanical equipment family")) {
                _ = transaction.Start();
                _ = RevitFamilyFixtureHarness.EnsureFamilyType(familyDocument, "Primary");
                _ = transaction.Commit();
            }

            var familyPath = RevitFamilyFixtureHarness.SaveDocumentCopy(familyDocument, outputDirectory, "bind-mech-equip");
            var loadedFamily = RevitFamilyFixtureHarness.LoadFamilyIntoProject(application, projectDocument, familyPath);
            Assert.That(loadedFamily, Is.Not.Null);

            var fixture = CreateBoundSchedule(projectDocument, loadedFamily!, scheduleName, includeCombinedAndCount,
                out var schedule, instanceCount, groupedRows);
            var entry = CollectEntry(projectDocument, schedule.Id.Value(), collectionRowBudget);
            assert(projectDocument, fixture, entry);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            RevitFamilyFixtureHarness.CloseDocument(projectDocument);
        }
    }

    private static BindingFixture CreateBoundSchedule(
        Document projectDocument,
        Family loadedFamily,
        string scheduleName,
        bool includeCombinedAndCount,
        out ViewSchedule schedule,
        int instanceCount = 2,
        bool groupedRows = false
    ) {
        using var transaction = new Transaction(projectDocument, $"Create schedule '{scheduleName}'");
        _ = transaction.Start();

        var symbol = (FamilySymbol)projectDocument.GetElement(loadedFamily.GetFamilySymbolIds().First());
        if (!symbol.IsActive)
            symbol.Activate();
        _ = symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.Set(TypeComment);

        var level = new FilteredElementCollector(projectDocument)
            .OfClass(typeof(Level))
            .Cast<Level>()
            .OrderBy(item => item.Elevation)
            .First();
        var instanceIds = new List<long>();
        var marks = Enumerable.Range(0, instanceCount)
            .Select(index => index switch { 0 => MarkA, 1 => MarkB, _ => $"PE-{index + 1:D3}" });
        foreach (var (mark, index) in marks.Select((mark, index) => (mark, index))) {
            var position = new XYZ(index * 10, 0, 0);
            var instance = projectDocument.Create.NewFamilyInstance(position, symbol, level, StructuralType.NonStructural);
            _ = instance.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(mark);
            instanceIds.Add(instance.Id.Value());
        }

        schedule = ViewSchedule.CreateSchedule(projectDocument, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
        schedule.Name = scheduleName;
        schedule.Definition.IsItemized = !groupedRows;
        _ = AddSchedulableField(schedule, "Mark");
        _ = AddSchedulableField(schedule, "Type Comments");

        if (includeCombinedAndCount) {
            _ = AddSchedulableField(schedule, "Count");
            var combinedParts = new List<TableCellCombinedParameterData>();
            foreach (var builtIn in new[] { BuiltInParameter.ALL_MODEL_MARK, BuiltInParameter.ALL_MODEL_TYPE_COMMENTS }) {
                var part = TableCellCombinedParameterData.Create();
                part.ParamId = new ElementId(builtIn);
                part.Separator = " / ";
                combinedParts.Add(part);
            }

            Assert.That(schedule.Definition.IsValidCombinedParameters(combinedParts), Is.True);
            _ = schedule.Definition.InsertCombinedParameterField(
                combinedParts,
                "Mark + Type Comments",
                schedule.Definition.GetFieldCount()
            );
            foreach (var part in combinedParts)
                part.Dispose();
        }

        _ = transaction.Commit();
        return new BindingFixture(symbol.Id.Value(), instanceIds);
    }

    private static ScheduleField AddSchedulableField(ViewSchedule schedule, string fieldName) {
        var schedulableField = schedule.Definition.GetSchedulableFields()
            .First(field =>
                string.Equals(field.GetName(schedule.Document), fieldName, StringComparison.OrdinalIgnoreCase));
        return schedule.Definition.AddField(schedulableField);
    }
}
