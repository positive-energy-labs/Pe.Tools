using Autodesk.Revit.DB.Structure;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Parameters;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ParameterValueApplyProofTests {
    private const string FamilyName = "_PE_DA_ApplyMechEquip";
    private const string LengthParameterName = "PE Proof Length";
    private const string FlagParameterName = "PE Proof Flag";
    private const string MarkA = "PE-A";
    private const string MarkB = "PE-B";
    private const string TypeComment = "TC-1";

    private static readonly long MarkParameterId = (long)BuiltInParameter.ALL_MODEL_MARK;
    private static readonly long TypeCommentsParameterId = (long)BuiltInParameter.ALL_MODEL_TYPE_COMMENTS;

    [Test]
    public void One_type_write_reaches_six_placed_fans_and_leaves_the_control_unchanged(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SixFans", (doc, fixture) => {
            var symbol = (FamilySymbol)doc.GetElement(fixture.SymbolId.ToElementId());
            var flowId = BindShared(doc, "PE Fan Flow", SpecTypeId.AirFlow, false, false);
            var guid = ((SharedParameterElement)doc.GetElement(flowId.ToElementId())).GuidValue;
            var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().First();
            var fans = fixture.InstanceIds.Select(id => (FamilyInstance)doc.GetElement(id.ToElementId())).ToList();
            FamilyInstance control = null!;
            FamilySymbol spare = null!;
            Commit(doc, () => {
                _ = symbol.get_Parameter(guid)!.Set(UnitUtils.ConvertToInternalUnits(500, UnitTypeId.CubicFeetPerMinute));
                var other = (FamilySymbol)symbol.Duplicate("Control");
                spare = (FamilySymbol)symbol.Duplicate("Unplaced");
                if (!other.IsActive) other.Activate();
                FamilyInstance Place(int index, FamilySymbol type) =>
                    doc.Create.NewFamilyInstance(new XYZ(index * 10, 0, 0), type, level, StructuralType.NonStructural);
                for (var i = 2; i < 6; i++) fans.Add(Place(i, symbol));
                control = Place(6, other);
            });
            double Flow(FamilyInstance fan) => UnitUtils.ConvertFromInternalUnits(
                doc.GetElement(fan.GetTypeId()).get_Parameter(guid)!.AsDouble(), UnitTypeId.CubicFeetPerMinute);
            Assert.That(Flow(control), Is.EqualTo(500).Within(1e-8));
            var edit = new ParameterValueEdit(symbol.Id.Value(), flowId, Value: "450", Unit: "CFM", UniqueId: symbol.UniqueId);
            var plan = ParameterValueApplier.Apply(doc, new([edit, edit with { ElementId = 0, UniqueId = spare.UniqueId }], DryRun: true));
            Assert.That(plan.Results.Select(r => r.Ok), Is.All.True, string.Join(" / ", plan.Results.Select(r => r.Error)));
            var target = plan.Results[0].Current!;
            var reach = plan.Types!.Single(type => type.UniqueId == symbol.UniqueId);
            var zero = plan.Types!.Single(type => type.UniqueId == spare.UniqueId);
            Assert.Multiple(() => {
                Assert.That(target.Scope, Is.EqualTo("type"));
                Assert.That(target.Identity!.Key, Is.EqualTo($"shared:{guid:D}"));
                Assert.That(target.SpecTypeId, Is.EqualTo(SpecTypeId.AirFlow.TypeId));
                Assert.That(target.DisplayUnit, Is.Not.Null);
                Assert.That(target.DocumentKey, Is.EqualTo(plan.DocumentKey).And.Not.Null);
                Assert.That(reach.AffectedCount, Is.EqualTo(6));
                Assert.That(reach.PlacedUniqueIds, Is.EquivalentTo(fans.Select(fan => fan.UniqueId)));
                Assert.That(zero.AffectedCount, Is.Zero);
                Assert.That(zero.PlacedUniqueIds, Is.Empty);
                Assert.That(zero.Uncounted, Is.Null);
            });
            var request = new ParameterValueApplyRequest([edit with { Expected = target }], ExpectedDocumentKey: plan.DocumentKey, Atomic: true);
            var wrong = ParameterValueApplier.Apply(doc, request with { ExpectedDocumentKey = "other" });
            Assert.That(wrong.Results.Single().Code, Is.EqualTo(EditRefusalCode.DocumentMismatch));
            Assert.That(Flow(fans[0]), Is.EqualTo(500).Within(1e-8));
            var write = ParameterValueApplier.Apply(doc, request);
            Assert.That(write.Applied, Is.EqualTo(1), write.Results.Single().Error);
            Assert.That(write.Results.Single().Kept!.UniqueId, Is.EqualTo(symbol.UniqueId));
            var changed = fans.Count(fan => Math.Abs(Flow(fan) - 450) < 1e-8);
            TestContext.WriteLine($"Fan instances edited {changed}/{fans.Count}, type writes {write.Applied}/1, control {Flow(control)} CFM.");
            Assert.That(changed, Is.EqualTo(6));
            Assert.That(Flow(control), Is.EqualTo(500).Within(1e-8));
        });
    }

    [Test]
    public void Duplicate_labels_mismatched_references_and_deleted_owners_are_refused(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "ExactOwners", (doc, fixture) => {
            var first = doc.GetElement(fixture.InstanceIds[0].ToElementId());
            var second = doc.GetElement(fixture.InstanceIds[1].ToElementId());
            _ = BindShared(doc, "Mark", SpecTypeId.String.Text, false);
            _ = BindShared(doc, "Type Comments", SpecTypeId.String.Text, false);
            var edit = new ParameterValueEdit(first.Id.Value(), MarkParameterId, Value: "Changed", UniqueId: first.UniqueId);
            var plan = ParameterValueApplier.Apply(doc, new([
                edit, edit with { ParameterId = null, ParameterName = "Mark" },
                edit with { ParameterId = null, ParameterName = "Type Comments" }
            ], DryRun: true));
            Assert.That(plan.Results.Skip(1).Select(result => result.Code), Is.All.EqualTo(EditRefusalCode.AmbiguousParameterName));
            edit = edit with { Expected = plan.Results[0].Current };
            var mismatch = ParameterValueApplier.Apply(doc, new([edit with { ElementId = second.Id.Value() }]));
            Assert.That(mismatch.Results.Single().Code, Is.EqualTo(EditRefusalCode.ElementReferenceMismatch));
            Assert.That(ReadInstanceMark(doc, fixture.InstanceIds[0]), Is.EqualTo(MarkA));
            Commit(doc, () => doc.Delete(first.Id));
            var deleted = ParameterValueApplier.Apply(doc, new([edit]));
            Assert.That(deleted.Results.Single().Code, Is.EqualTo(EditRefusalCode.TargetUnresolved));
            Assert.That(ReadInstanceMark(doc, fixture.InstanceIds[1]), Is.EqualTo(MarkB));
        });
    }

    [Test]
    public void Atomic_edits_normalize_aliases_and_refuse_a_locked_member_before_writing(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "AtomicOwners", (doc, fixture) => {
            var first = doc.GetElement(fixture.InstanceIds[0].ToElementId());
            var second = doc.GetElement(fixture.InstanceIds[1].ToElementId());
            var length = first.LookupParameter(LengthParameterName)!;
            var edit = new ParameterValueEdit(first.Id.Value(), length.Id.Value(), Value: "2' 6\"", Expected: ParameterTargets.Read(first, length));
            var mark = new ParameterValueEdit(second.Id.Value(), MarkParameterId, Value: "Changed",
                Expected: ParameterTargets.Read(second, second.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!));
            var result = ParameterValueApplier.Apply(doc, new([edit, edit with { Value = "30", Unit = "Inches" }, mark], Atomic: true));
            Assert.That(result.Results.Select(r => r.Ok), Is.All.True, string.Join(" / ", result.Results.Select(r => r.Error)));
            Assert.That(first.LookupParameter(LengthParameterName)!.AsDouble(), Is.EqualTo(2.5));
            Assert.That(ReadInstanceMark(doc, fixture.InstanceIds[1]), Is.EqualTo("Changed"));
            Commit(doc, () => {
                var group = doc.Create.NewGroup([first.Id]);
                doc.Regenerate();
                _ = doc.Create.PlaceGroup(new XYZ(60, 0, 0), group.GroupType);
                second.Pinned = true;
            });
            var allowed = ApplyReviewed(doc,
                new ParameterValueEdit(first.Id.Value(), MarkParameterId, Value: "Allowed"),
                new ParameterValueEdit(second.Id.Value(), (long)BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS, Value: "Pinned"));
            Assert.That(allowed.Applied, Is.EqualTo(2), string.Join(" / ", allowed.Results.Select(r => r.Error)));
            Assert.That(ReadInstanceMark(doc, first.Id.Value()), Is.EqualTo("Allowed"));
            Assert.That(second.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)!.AsString(), Is.EqualTo("Pinned"));
            var type = doc.GetElement(fixture.SymbolId.ToElementId());
            var comments = type.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!;
            var valid = new ParameterValueEdit(fixture.SymbolId, TypeCommentsParameterId, Value: "Must not write", Expected: ParameterTargets.Read(type, comments));
            var member = first.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)!;
            var locked = new ParameterValueEdit(first.Id.Value(), member.Id.Value(), Value: "Must not write", Expected: ParameterTargets.Read(first, member));
            var refused = ParameterValueApplier.Apply(doc, new([valid, locked], Atomic: true));
            Assert.That(refused.Applied, Is.Zero);
            Assert.That(member.AsString(), Is.Null.Or.Empty);
            Assert.That(refused.Results[0].CauseCode, Is.EqualTo(EditRefusalCode.LockedGroup));
            Assert.That(refused.Results[1].Code, Is.EqualTo(EditRefusalCode.LockedGroup));
            Assert.That(type.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(), Is.EqualTo(TypeComment));
            Assert.That(first.LookupParameter(LengthParameterName)!.AsDouble(), Is.EqualTo(2.5));
        });
    }

    [Test]
    public void Batch_write_sets_instance_mark_and_fans_type_comments_out_through_the_symbol(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Batch_write_sets_instance_mark_and_fans_type_comments_out_through_the_symbol),
            (projectDocument, fixture) => {
                var data = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-EDITED"),
                    new ParameterValueEdit(fixture.SymbolId, TypeCommentsParameterId, Value: "TC-EDITED"));

                Assert.Multiple(() => {
                    Assert.That(data.Applied, Is.EqualTo(2));
                    Assert.That(data.DryRun, Is.False);
                    Assert.That(data.Results.Where(result => !result.Ok), Is.Empty,
                        string.Join("; ", data.Results.Where(result => !result.Ok).Select(result => result.Error)));

                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo("PE-EDITED"));
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[1]), Is.EqualTo(MarkB));

                    var symbol = projectDocument.GetElement(fixture.SymbolId.ToElementId());
                    Assert.That(symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(),
                        Is.EqualTo("TC-EDITED"));

                    foreach (var instanceId in fixture.InstanceIds) {
                        var instance = (FamilyInstance)projectDocument.GetElement(instanceId.ToElementId());
                        Assert.That(instance.Symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(),
                            Is.EqualTo("TC-EDITED"));
                    }
                });
            });
    }

    [Test]
    public void DryRun_parses_and_reports_but_writes_nothing(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.DryRun_parses_and_reports_but_writes_nothing),
            (projectDocument, fixture) => {
                var request = new ParameterValueApplyRequest(
                    [
                        new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-DRY"),
                        new ParameterValueEdit(fixture.SymbolId, TypeCommentsParameterId, Value: "TC-DRY")
                    ],
                    DryRun: true
                );

                var data = ParameterValueApplier.Apply(projectDocument, request);

                Assert.Multiple(() => {
                    Assert.That(data.Applied, Is.EqualTo(0));
                    Assert.That(data.DryRun, Is.True);
                    Assert.That(data.Results, Has.Count.EqualTo(2));
                    foreach (var result in data.Results) {
                        Assert.That(result.Ok, Is.True, result.Error);
                        Assert.That(result.ParsedRaw, Is.Not.Null,
                            $"dry-run result {result.Index} must report what would be written");
                    }
                    var instance = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId());
                    Assert.That(data.Results[0].Current, Is.EqualTo(ParameterTargets.Read(instance,
                        instance.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!)));
                    Assert.That(data.Results[0].Current!.RawValue, Is.EqualTo(MarkA));
                    Assert.That(data.Results[1].Current!.ElementId, Is.EqualTo(fixture.SymbolId));

                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo(MarkA));
                    var symbol = projectDocument.GetElement(fixture.SymbolId.ToElementId());
                    Assert.That(symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString(),
                        Is.EqualTo(TypeComment));
                });
            });
    }

    [Test]
    public void ReadOnly_parameter_is_rejected_per_edit_while_the_valid_edit_still_applies(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.ReadOnly_parameter_is_rejected_per_edit_while_the_valid_edit_still_applies),
            (projectDocument, fixture) => {
                var instance = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId());
                var readOnlyParameter = instance.Parameters
                    .Cast<Parameter>()
                    .FirstOrDefault(parameter => parameter.IsReadOnly);
                Assert.That(readOnlyParameter, Is.Not.Null,
                    "Fixture precondition: the instance must expose at least one read-only parameter.");

                var data = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], readOnlyParameter!.Id.Value(),
                        ParameterName: readOnlyParameter.Definition?.Name, Value: "Nope"),
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-EDITED"));

                Assert.Multiple(() => {
                    Assert.That(data.Applied, Is.EqualTo(1));
                    Assert.That(data.Results[0].Ok, Is.False);
                    Assert.That(data.Results[0].Code, Is.EqualTo(EditRefusalCode.ReadOnly));
                    Assert.That(data.Results[0].Error, Does.Contain("read-only"));
                    Assert.That(data.Results[1].Ok, Is.True, data.Results[1].Error);
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo("PE-EDITED"));
                });
            });
    }

    [Test]
    public void Length_parameter_accepts_imperial_display_string_and_stores_raw_feet(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Length_parameter_accepts_imperial_display_string_and_stores_raw_feet),
            (projectDocument, fixture) => {
                var instance = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId());
                var lengthParameter = instance.LookupParameter(LengthParameterName);
                Assert.That(lengthParameter, Is.Not.Null,
                    $"Fixture precondition: instance family parameter '{LengthParameterName}' must exist.");
                Assert.That(lengthParameter!.StorageType, Is.EqualTo(StorageType.Double));

                var data = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], lengthParameter.Id.Value(), Value: "2' 6\""));

                Assert.Multiple(() => {
                    Assert.That(data.Applied, Is.EqualTo(1));
                    Assert.That(data.Results[0].Ok, Is.True, data.Results[0].Error);
                    Assert.That(data.Results[0].ParsedRaw, Is.Not.Null);
                    Assert.That(double.Parse(data.Results[0].ParsedRaw!, System.Globalization.CultureInfo.InvariantCulture),
                        Is.EqualTo(2.5).Within(1e-9), "parsedRaw carries the raw internal feet");

                    var reread = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                        .LookupParameter(LengthParameterName)!;
                    Assert.That(reread.AsDouble(), Is.EqualTo(2.5).Within(1e-9));
                });
            });
    }

    [Test]
    public void Unit_conversion_is_exact_via_revits_own_tables_and_symbols_resolve_within_spec(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Unit_conversion_is_exact_via_revits_own_tables_and_symbols_resolve_within_spec),
            (projectDocument, fixture) => {
                var lengthParameter = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                    .LookupParameter(LengthParameterName)!;
                var expectedFeet = UnitUtils.ConvertToInternalUnits(30, UnitTypeId.Inches);
                var inchSymbol = ParameterUnitResolver.GetValidSymbols(UnitTypeId.Inches)
                    .Select(ParameterUnitResolver.GetSymbolLabel)
                    .FirstOrDefault(label => !string.IsNullOrWhiteSpace(label));
                Assert.That(inchSymbol, Is.Not.Null, "Inches must expose at least one symbol label.");

                var data = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], lengthParameter.Id.Value(),
                        Value: "30", Unit: "Inches"),
                    new ParameterValueEdit(fixture.InstanceIds[1], MarkParameterId, Value: "PE-KEEP"),
                    new ParameterValueEdit(fixture.InstanceIds[1],
                        projectDocument.GetElement(fixture.InstanceIds[1].ToElementId())
                            .LookupParameter(LengthParameterName)!.Id.Value(),
                        Value: "30", Unit: inchSymbol));

                Assert.Multiple(() => {
                    Assert.That(data.Results.Where(result => !result.Ok), Is.Empty,
                        string.Join("; ", data.Results.Where(result => !result.Ok).Select(result => result.Error)));
                    foreach (var instanceId in fixture.InstanceIds) {
                        var reread = projectDocument.GetElement(instanceId.ToElementId())
                            .LookupParameter(LengthParameterName)!.AsDouble();
                        Assert.That(reread, Is.EqualTo(expectedFeet), $"instance {instanceId}");
                    }
                });
            });
    }

    [Test]
    public void Bare_numerals_on_measurable_doubles_are_rejected_unless_rawInternal(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Bare_numerals_on_measurable_doubles_are_rejected_unless_rawInternal),
            (projectDocument, fixture) => {
                var lengthParameterId = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                    .LookupParameter(LengthParameterName)!.Id.Value();

                var bare = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], lengthParameterId, Value: "2.5"));
                var both = ApplyReviewed(projectDocument, new ParameterValueEdit(fixture.InstanceIds[0], lengthParameterId,
                    Value: "2.5", Unit: "Feet", RawInternal: true));
                var raw = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], lengthParameterId, Value: "2.5", RawInternal: true));

                Assert.Multiple(() => {
                    Assert.That(bare.Results[0].Code, Is.EqualTo(EditRefusalCode.AmbiguousBareNumber));
                    Assert.That(bare.Results[0].Error, Does.Contain("ambiguous"));
                    Assert.That(both.Results[0].Ok, Is.False);
                    Assert.That(both.Results[0].Error, Does.Contain("mutually exclusive"));
                    Assert.That(raw.Results[0].Ok, Is.True, raw.Results[0].Error);
                    Assert.That(projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                        .LookupParameter(LengthParameterName)!.AsDouble(), Is.EqualTo(2.5));
                });
            });
    }

    [Test]
    public void Bare_number_writes_only_unitless_general_specs_and_refuses_unit_bearing_specs(UIApplication uiApplication) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Bare_number_writes_only_unitless_general_specs_and_refuses_unit_bearing_specs),
            (projectDocument, fixture) => {
                Parameter Probe(string name) =>
                    projectDocument.GetElement(fixture.InstanceIds[0].ToElementId()).LookupParameter(name)!;
                ParameterValueEditResult Write(string name, string value) =>
                    ApplyReviewed(projectDocument, new ParameterValueEdit(fixture.InstanceIds[0], Probe(name).Id.Value(), Value: value)).Results.Single();

                var (numberName, _) = BareProbes()[0];
                Assert.That(projectDocument.GetUnits().GetFormatOptions(SpecTypeId.Number).GetUnitTypeId(), Is.EqualTo(UnitTypeId.General));
                Assert.That(UnitUtils.GetValidUnits(BareProbes()[1].Spec).Select(unit => unit.TypeId), Does.Contain(UnitTypeId.Percentage.TypeId), "the percent probe can mean 7 or 7%");
                foreach (var (value, expected) in new[] { ("7", 7.0), ("0.5", 0.5) }) {
                    var written = Write(numberName, value);
                    Assert.That(written.Ok, Is.True, written.Error);
                    Assert.That(Probe(numberName).AsDouble(), Is.EqualTo(expected), value);
                }

                foreach (var (name, _) in BareProbes().Skip(1)) {
                    var before = Probe(name).AsDouble();
                    var refused = Write(name, "7");
                    Assert.Multiple(() => {
                        Assert.That(refused.Ok, Is.False, name);
                        Assert.That(refused.Error, Does.Contain("ambiguous").And.Contain(name));
                        Assert.That(Probe(name).AsDouble(), Is.EqualTo(before), name);
                    });
                }
            });
    }

    private static (string Name, ForgeTypeId Spec)[] BareProbes() => [
        ("PE Proof Number", SpecTypeId.Number),
        ("PE Proof Percent", SpecTypeId.Factor),
        ("PE Proof Slope", SpecTypeId.Slope),
        ("PE Proof Angle", SpecTypeId.Angle),
        ("PE Proof Air Flow", SpecTypeId.AirFlow)
    ];

    [Test]
    public void Invalid_unit_fails_listing_the_specs_valid_vocabulary_and_dryRun_echoes_display(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Invalid_unit_fails_listing_the_specs_valid_vocabulary_and_dryRun_echoes_display),
            (projectDocument, fixture) => {
                var lengthParameterId = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                    .LookupParameter(LengthParameterName)!.Id.Value();

                var wrongUnit = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest(
                    [new ParameterValueEdit(fixture.InstanceIds[0], lengthParameterId, Value: "1500", Unit: "CFM")],
                    DryRun: true));
                var data = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest(
                    [new ParameterValueEdit(fixture.InstanceIds[0], lengthParameterId, Value: "30", Unit: "Inches")],
                    DryRun: true));

                Assert.Multiple(() => {
                    Assert.That(wrongUnit.Results[0].Code, Is.EqualTo(EditRefusalCode.InvalidUnit));
                    Assert.That(wrongUnit.Results[0].Error, Does.Contain("not valid"));
                    Assert.That(wrongUnit.Results[0].Error, Does.Contain("Feet").IgnoreCase);

                    Assert.That(data.Results[0].Ok, Is.True, data.Results[0].Error);
                    var expectedDisplay = UnitFormatUtils.Format(
                        projectDocument.GetUnits(),
                        SpecTypeId.Length,
                        UnitUtils.ConvertToInternalUnits(30, UnitTypeId.Inches),
                        forEditing: false);
                    Assert.That(data.Results[0].ParsedDisplay, Is.EqualTo(expectedDisplay));

                    Assert.That(projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                        .LookupParameter(LengthParameterName)!.AsDouble(), Is.EqualTo(0));
                });
            });
    }

    [Test]
    public void Wet_edits_refuse_stale_or_missing_evidence_and_names_are_dry_run_only(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Wet_edits_refuse_stale_or_missing_evidence_and_names_are_dry_run_only),
            (projectDocument, fixture) => {
                var edit = new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-LATE");
                var read = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest([edit], DryRun: true));
                using (var transaction = new Transaction(projectDocument, "Concurrent edit")) {
                    _ = transaction.Start();
                    projectDocument.GetElement(fixture.InstanceIds[0].ToElementId())
                        .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("PE-OTHER");
                    _ = transaction.Commit();
                }

                var stale = ParameterValueApplier.Apply(projectDocument,
                    new ParameterValueApplyRequest([edit with { Expected = read.Results[0].Current }]));
                var missing = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest([edit]));
                var byName = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest([
                    new ParameterValueEdit(fixture.InstanceIds[0], ParameterName: "Mark", Value: "PE-NAME",
                        Expected: read.Results[0].Current)
                ]));

                Assert.Multiple(() => {
                    Assert.That(stale.Results[0].Error, Is.EqualTo(ParameterEditPlan.Stale(read.Results[0].Current!, stale.Results[0].Current!)));
                    Assert.That(stale.Results[0].Error, Does.Contain($"value expected '{read.Results[0].Current!.RawValue}', now 'PE-OTHER'"));
                    Assert.That(stale.Results[0].Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale));
                    Assert.That(missing.Results[0].Code, Is.EqualTo(EditRefusalCode.TargetEvidenceMissing));
                    Assert.That(stale.Results[0].Current!.RawValue, Is.EqualTo("PE-OTHER"));
                    Assert.That(missing.Results[0].Error, Is.EqualTo(ParameterEditPlan.MissingExpected));
                    Assert.That(byName.Results[0].Error, Does.Contain("dry-run discovery only"));
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo("PE-OTHER"));
                });
            });
    }

    [Test]
    public void Identical_edits_to_one_parameter_write_once_and_differing_ones_refuse_together(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.Identical_edits_to_one_parameter_write_once_and_differing_ones_refuse_together),
            (projectDocument, fixture) => {
                var same = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-SAME"),
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-SAME"));
                var differing = ApplyReviewed(projectDocument,
                    new ParameterValueEdit(fixture.InstanceIds[1], MarkParameterId, Value: "PE-ONE"),
                    new ParameterValueEdit(fixture.InstanceIds[1], MarkParameterId, Value: "PE-TWO"));

                Assert.Multiple(() => {
                    Assert.That(same.Results.Select(result => result.Ok), Is.All.True);
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo("PE-SAME"));
                    Assert.That(differing.Results.Select(result => result.Error), Is.All.EqualTo(ParameterEditPlan.AliasConflict));
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[1]), Is.EqualTo(MarkB));
                });
            });
    }

    [Test]
    public void The_script_door_writes_without_evidence_but_keeps_alias_and_coalescing_rules(
        UIApplication uiApplication
    ) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.The_script_door_writes_without_evidence_but_keeps_alias_and_coalescing_rules),
            (projectDocument, fixture) => {
                var data = ParameterValueApplier.WriteWithoutEvidence(projectDocument, [
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-SCRIPT"),
                    new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-SCRIPT"),
                    new ParameterValueEdit(fixture.InstanceIds[1], MarkParameterId, Value: "PE-ONE"),
                    new ParameterValueEdit(fixture.InstanceIds[1], MarkParameterId, Value: "PE-TWO")
                ]);

                Assert.Multiple(() => {
                    Assert.That(data.Results.Take(2).Select(result => result.Ok), Is.All.True);
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[0]), Is.EqualTo("PE-SCRIPT"));
                    Assert.That(data.Results.Skip(2).Select(result => result.Error), Is.All.EqualTo(ParameterEditPlan.AliasConflict));
                    Assert.That(ReadInstanceMark(projectDocument, fixture.InstanceIds[1]), Is.EqualTo(MarkB));
                });
            });
    }

    [Test]
    public void YesNo_parameter_accepts_true_and_refuses_other_integers(UIApplication uiApplication) {
        RunWithPlacedInstances(
            uiApplication,
            nameof(this.YesNo_parameter_accepts_true_and_refuses_other_integers),
            (projectDocument, fixture) => {
                var flagId = projectDocument.GetElement(fixture.InstanceIds[0].ToElementId()).LookupParameter(FlagParameterName)!.Id.Value();
                var applied = ApplyReviewed(projectDocument, new ParameterValueEdit(fixture.InstanceIds[0], flagId, Value: "TRUE"));
                Assert.That(applied.Results.Single().Ok, Is.True, applied.Results.Single().Error);
                Assert.That(projectDocument.GetElement(fixture.InstanceIds[0].ToElementId()).LookupParameter(FlagParameterName)!.AsInteger(), Is.EqualTo(1));
                foreach (var value in new[] { "2", "-5" }) {
                    var refused = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest(
                        [new ParameterValueEdit(fixture.InstanceIds[1], flagId, Value: value)], DryRun: true)).Results.Single();
                    Assert.That(refused.Ok, Is.False, value);
                    Assert.That(refused.Error, Does.Contain($"'{value}'").And.Contain(FlagParameterName).And.Contain("Yes/No"));
                }
            });
    }

    [Test]
    public void Shared_write_a_reports_what_revit_holds_when_it_shows_the_value_differently(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteA", (doc, fixture) => {
            var length = doc.GetElement(fixture.InstanceIds[0].ToElementId()).LookupParameter(LengthParameterName)!.Id.Value();
            const string sent = "1.2345678901234567";
            var results = ApplyReviewed(doc,
                new ParameterValueEdit(fixture.InstanceIds[0], length, Value: sent, RawInternal: true),
                new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE  SPACED ")).Results;
            foreach (var result in results)
                TestContext.WriteLine($"sent {result.ParsedRaw}; kept raw '{result.Kept?.RawValue}', shown '{result.Kept?.DisplayValue}'");
            Assert.Multiple(() => {
                foreach (var result in results) Assert.That(result.Kept, Is.EqualTo(Live(doc, result.Kept!)), result.Error);
                Assert.That(double.Parse(results[0].Kept!.RawValue!, System.Globalization.CultureInfo.InvariantCulture),
                    Is.EqualTo(double.Parse(sent, System.Globalization.CultureInfo.InvariantCulture)).Within(1e-12));
                Assert.That(results[0].Kept!.DisplayValue, Is.Not.EqualTo(results[0].Kept!.RawValue), "Revit shows a rounded length");
                Assert.That(results[0].Current!.RawValue, Is.EqualTo("0"), "current stays the value before the write");
            });
        });
    }

    [Test]
    public void Shared_write_b_keeps_the_value_an_updater_set_during_the_commit(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteB", (doc, fixture) => {
            var updater = new MarkUpdater(uiApplication.ActiveAddInId);
            UpdaterRegistry.RegisterUpdater(updater, doc, true);
            try {
                UpdaterRegistry.AddTrigger(updater.GetUpdaterId(), doc, new ElementCategoryFilter(BuiltInCategory.OST_MechanicalEquipment),
                    Element.GetChangeTypeParameter(new ElementId(BuiltInParameter.ALL_MODEL_MARK)));
                var result = ApplyReviewed(doc, new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-SENT")).Results.Single();
                Assert.Multiple(() => {
                    Assert.That(result.Ok, Is.True, result.Error);
                    Assert.That((result.Current!.RawValue, result.ParsedRaw, result.Kept!.RawValue), Is.EqualTo((MarkA, "PE-SENT", MarkUpdater.Kept)));
                    Assert.That(ReadInstanceMark(doc, fixture.InstanceIds[0]), Is.EqualTo(MarkUpdater.Kept));
                });
            } finally {
                UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId(), doc);
            }
        });
    }

    [Test]
    public void Shared_write_c_put_back_refuses_a_value_changed_since_and_names_both(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteC", (doc, fixture) => {
            var written = ApplyReviewed(doc, new ParameterValueEdit(fixture.InstanceIds[0], MarkParameterId, Value: "PE-WROTE")).Results.Single();
            Commit(doc, () => _ = doc.GetElement(fixture.InstanceIds[0].ToElementId()).get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set("PE-LATER"));
            var back = PutBack(doc, written);
            Assert.Multiple(() => {
                Assert.That(back.Ok, Is.False);
                Assert.That(back.Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale));
                Assert.That(back.Error, Does.Contain("'PE-WROTE'").And.Contain("'PE-LATER'"));
                Assert.That(back.Kept, Is.Null, "nothing was written");
                Assert.That(ReadInstanceMark(doc, fixture.InstanceIds[0]), Is.EqualTo("PE-LATER"));
            });
        });
    }

    [Test]
    public void Shared_write_d_puts_blank_text_back_as_empty_text(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteD", (doc, fixture) => {
            var text = BindShared(doc, "PE Proof Text", SpecTypeId.String.Text, hideWhenNoValue: false);
            var edit = new ParameterValueEdit(fixture.InstanceIds[0], ParameterName: "PE Proof Text", Value: "PE-FILLED");
            var plan = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest([edit], DryRun: true)).Results.Single();
            Assert.That(plan.Current!.HasValue, Is.False, "Fixture precondition: a new shared text parameter has no value.");
            Assert.That(plan.CanPutBack, Is.True);
            var written = ApplyReviewed(doc, edit with { ParameterId = text, ParameterName = null }).Results.Single();
            var back = PutBack(doc, written);
            TestContext.WriteLine($"after put-back: HasValue {back.Kept?.HasValue}, raw {(back.Kept?.RawValue is { } raw ? $"'{raw}'" : "null")}");
            Assert.Multiple(() => {
                Assert.That(back.Ok, Is.True, back.Error);
                Assert.That(back.Kept!.RawValue ?? "", Is.Empty);
            });
        });
    }

    [Test]
    public void Shared_write_e_finds_a_type_parameter_by_name_from_a_unit_and_counts_its_units(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteE", (doc, fixture) => {
            var units = fixture.InstanceIds.Select(id => doc.GetElement(id.ToElementId()).UniqueId).ToList();
            var symbol = doc.GetElement(fixture.SymbolId.ToElementId());
            ParameterValueEdit Ask(string unit, string name, string value) => new(0, ParameterName: name, Value: value, UniqueId: unit);
            var plan = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(
                [Ask(units[0], "Type Comments", "TC-NEW"), Ask(units[1], "Type Comments", "TC-NEW"), Ask(units[0], "Mark", "PE-UNIT")], DryRun: true));
            var differing = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(
                [Ask(units[0], "Type Comments", "TC-ONE"), Ask(units[1], "Type Comments", "TC-TWO")], DryRun: true));
            var exact = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(
                [new ParameterValueEdit(0, TypeCommentsParameterId, Value: "TC-NEW", UniqueId: units[0])], DryRun: true)).Results.Single();
            Assert.Multiple(() => {
                Assert.That(plan.Results.Select(result => result.Ok), Is.All.True);
                Assert.That(plan.Results.Select(result => result.Current!.UniqueId), Is.EqualTo(new[] { symbol.UniqueId, symbol.UniqueId, units[0] }));
                var type = plan.Types!.Single();
                Assert.That((type.UniqueId, type.Uncounted), Is.EqualTo((symbol.UniqueId, (string?)null)));
                Assert.That(type.PlacedUniqueIds, Is.EquivalentTo(units));
                Assert.That(differing.Results.Select(result => result.Code), Is.All.EqualTo(EditRefusalCode.AliasConflict));
                Assert.That(exact.Ok, Is.False, "an exact id still means exactly the element given");
            });
            var target = plan.Results[0].Current!;
            var written = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(
                [new ParameterValueEdit(target.ElementId, target.ParameterId, Value: "TC-NEW", Expected: target, UniqueId: target.UniqueId)]));
            Assert.That(written.Results.Single().Kept!.RawValue, Is.EqualTo("TC-NEW"), written.Results.Single().Error);
            Assert.That(written.Types, Is.Null);
        });
    }

    [Test]
    public void Shared_write_g_clears_a_blank_number_only_when_revit_can(UIApplication uiApplication) {
        RunWithPlacedInstances(uiApplication, "SharedWriteG", (doc, fixture) => {
            var hidden = BindShared(doc, "PE Proof Hidden", SpecTypeId.Number, hideWhenNoValue: true);
            var plain = BindShared(doc, "PE Proof Plain", SpecTypeId.Number, hideWhenNoValue: false);
            var edits = new[] { hidden, plain }.Select(id => new ParameterValueEdit(fixture.InstanceIds[0], id, Value: "7")).ToArray();
            var plan = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(edits, DryRun: true)).Results;
            Assert.That(plan.Select(result => result.Current!.HasValue), Is.All.False, "Fixture precondition: new shared numbers have no value.");
            Assert.That(plan.Select(result => result.CanPutBack), Is.EqualTo(new bool?[] { true, false }));
            var written = ApplyReviewed(doc, edits).Results;
            Assert.That(written.Select(result => result.Ok), Is.All.True, string.Join(" / ", written.Select(result => result.Error)));
            var empty = ApplyReviewed(doc, new ParameterValueEdit(fixture.InstanceIds[0], hidden, Value: "")).Results.Single();
            var back = written.Select(result => PutBack(doc, result)).ToList();
            Assert.Multiple(() => {
                Assert.That(written.Select(result => result.Kept!.RawValue), Is.All.EqualTo("7"));
                Assert.That(empty.Error, Does.Contain("A value is required"), "an empty value never clears");
                Assert.That(back[0].Ok, Is.True, back[0].Error);
                Assert.That(back[0].Kept!.HasValue, Is.False);
                Assert.That(back[1].Code, Is.EqualTo(EditRefusalCode.CannotClear));
                Assert.That(back[1].Error, Does.Contain("cannot be made blank"));
                Assert.That(Live(doc, written[1].Kept!).RawValue, Is.EqualTo("7"));
            });
        });
    }

    private static ParameterValueEditResult PutBack(Document doc, ParameterValueEditResult written) {
        var (was, wrote) = (written.Current!, written.Kept!);
        var clear = !was.HasValue && was.StorageType != RequestedParameterStorageType.String;
        return ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest([
            new ParameterValueEdit(wrote.ElementId, wrote.ParameterId, Value: clear ? null : was.RawValue ?? "", RawInternal: !clear,
                Expected: wrote, UniqueId: wrote.UniqueId, Clear: clear)
        ])).Results.Single();
    }

    private static ParameterTarget Live(Document doc, ParameterTarget target) {
        var element = doc.GetElement(target.UniqueId);
        return ParameterTargets.Read(element, target.ParameterId < 0
            ? element.get_Parameter((BuiltInParameter)target.ParameterId)
            : element.Parameters.Cast<Parameter>().Single(parameter => parameter.Id.Value() == target.ParameterId));
    }

    private static long BindShared(Document doc, string name, ForgeTypeId spec, bool hideWhenNoValue, bool instance = true) {
        using var file = new TempSharedParamFile(doc);
        var definition = (ExternalDefinition)file.TempGroup.Definitions.Create(
            new ExternalDefinitionCreationOptions(name, spec) { GUID = Guid.NewGuid(), HideWhenNoValue = hideWhenNoValue });
        _ = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(
            doc, definition, instance, GroupTypeId.Data, BuiltInCategory.OST_MechanicalEquipment);
        return SharedParameterElement.Lookup(doc, definition.GUID).Id.Value();
    }

    private static void Commit(Document doc, Action write) {
        using var transaction = new Transaction(doc, "Shared write proof");
        _ = transaction.Start();
        write();
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }

    private sealed class MarkUpdater(AddInId addIn) : IUpdater {
        public const string Kept = "PE-UPDATER";
        private readonly UpdaterId _id = new(addIn, Guid.NewGuid());

        public void Execute(UpdaterData data) {
            foreach (var id in data.GetModifiedElementIds())
                _ = data.GetDocument().GetElement(id).get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(Kept);
        }

        public UpdaterId GetUpdaterId() => this._id;
        public ChangePriority GetChangePriority() => ChangePriority.Annotations;
        public string GetUpdaterName() => "Pe mark proof updater";
        public string GetAdditionalInformation() => "Replaces every changed mark.";
    }

    private static ParameterValueApplyData ApplyReviewed(Document projectDocument, params ParameterValueEdit[] edits) {
        var read = ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest(edits, DryRun: true));
        return ParameterValueApplier.Apply(projectDocument, new ParameterValueApplyRequest(
            edits.Select((edit, index) => edit with { Expected = read.Results[index].Current }).ToList()));
    }

    private static string? ReadInstanceMark(Document projectDocument, long instanceId) =>
        projectDocument.GetElement(instanceId.ToElementId())
            .get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.AsString();

    private sealed record ApplyFixture(
        long SymbolId,
        List<long> InstanceIds
    );

    private static void RunWithPlacedInstances(
        UIApplication uiApplication,
        string testName,
        Action<Document, ApplyFixture> assert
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
                _ = RevitFamilyFixtureHarness.AddFamilyParameter(
                    familyDocument,
                    new RevitFamilyFixtureHarness.ParameterDefinitionSpec(
                        LengthParameterName,
                        SpecTypeId.Length,
                        GroupTypeId.Geometry,
                        IsInstance: true));
                _ = RevitFamilyFixtureHarness.AddFamilyParameter(
                    familyDocument,
                    new RevitFamilyFixtureHarness.ParameterDefinitionSpec(
                        FlagParameterName,
                        SpecTypeId.Boolean.YesNo,
                        GroupTypeId.Data,
                        IsInstance: true));
                foreach (var (name, spec) in BareProbes())
                    _ = RevitFamilyFixtureHarness.AddFamilyParameter(familyDocument,
                        new RevitFamilyFixtureHarness.ParameterDefinitionSpec(name, spec, GroupTypeId.Data, IsInstance: true));
                _ = transaction.Commit();
            }

            var familyPath = RevitFamilyFixtureHarness.SaveDocumentCopy(familyDocument, outputDirectory, "apply-mech-equip");
            var loadedFamily = RevitFamilyFixtureHarness.LoadFamilyIntoProject(application, projectDocument, familyPath);
            Assert.That(loadedFamily, Is.Not.Null);

            var fixture = PlaceInstances(projectDocument, loadedFamily!);
            assert(projectDocument, fixture);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            RevitFamilyFixtureHarness.CloseDocument(projectDocument);
        }
    }

    private static ApplyFixture PlaceInstances(Document projectDocument, Family loadedFamily) {
        using var transaction = new Transaction(projectDocument, "Place apply-proof instances");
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
        foreach (var (mark, position) in new[] { (MarkA, XYZ.Zero), (MarkB, new XYZ(10, 0, 0)) }) {
            var instance = projectDocument.Create.NewFamilyInstance(position, symbol, level, StructuralType.NonStructural);
            _ = instance.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)!.Set(mark);
            instanceIds.Add(instance.Id.Value());
        }

        _ = transaction.Commit();
        return new ApplyFixture(symbol.Id.Value(), instanceIds);
    }
}
