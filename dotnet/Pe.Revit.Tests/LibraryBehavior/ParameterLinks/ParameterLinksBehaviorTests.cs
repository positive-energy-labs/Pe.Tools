using Pe.Shared.Product;
using Pe.Shared.RevitData.Serialization;
using Pe.Revit.DocumentData.ParameterLinks;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Global.Services.ParameterLinks;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ParameterLinksBehaviorTests {
    [Test]
    public void Electrical_equipment_values_resolve_to_circuit_defaults_and_target_overrides(
        UIApplication uiApplication
    ) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["parameterLinks"]);
        var template = Directory.GetFiles(
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                    $"Autodesk\\RVT {uiApplication.Application.VersionNumber}\\Templates"),
                "Electrical-Default.rte",
                SearchOption.AllDirectories)
            .First();
        var document = uiApplication.Application.NewProjectDocument(template);
        var tagInstanceGuid = Guid.NewGuid();
        var mocpGuid = Guid.NewGuid();
        var tagResultGuid = Guid.NewGuid();
        var tagOverrideEnabledGuid = Guid.NewGuid();
        var tagOverrideValueGuid = Guid.NewGuid();
        var mocpResultGuid = Guid.NewGuid();
        var mocpOverrideEnabledGuid = Guid.NewGuid();
        var mocpOverrideValueGuid = Guid.NewGuid();
        ParameterLinksUpdater? updater = null;
        try {
            BindParameter(document, "_PE_TagInstance", tagInstanceGuid, SpecTypeId.String.Text,
                BuiltInCategory.OST_ElectricalEquipment);
            BindParameter(document, "_PE_MOCP", mocpGuid, SpecTypeId.Current,
                BuiltInCategory.OST_ElectricalEquipment);
            BindParameter(document, "_PE_Circuit_Tag", tagResultGuid, SpecTypeId.String.Text,
                BuiltInCategory.OST_ElectricalCircuit);
            BindParameter(document, "_PE_Circuit_Tag_Override", tagOverrideEnabledGuid,
                SpecTypeId.Boolean.YesNo, BuiltInCategory.OST_ElectricalCircuit);
            BindParameter(document, "_PE_Circuit_Tag_Override_Value", tagOverrideValueGuid,
                SpecTypeId.String.Text, BuiltInCategory.OST_ElectricalCircuit);
            BindParameter(document, "_PE_Circuit_MOCP", mocpResultGuid, SpecTypeId.Current,
                BuiltInCategory.OST_ElectricalCircuit);
            BindParameter(document, "_PE_Circuit_MOCP_Override", mocpOverrideEnabledGuid,
                SpecTypeId.Boolean.YesNo, BuiltInCategory.OST_ElectricalCircuit);
            BindParameter(document, "_PE_Circuit_MOCP_Override_Value", mocpOverrideValueGuid,
                SpecTypeId.Current, BuiltInCategory.OST_ElectricalCircuit);

            var transformerType = new FilteredElementCollector(document)
                .OfClass(typeof(FamilySymbol))
                .Cast<FamilySymbol>()
                .First(symbol => symbol.FamilyName.StartsWith("Dry Type Transformer", StringComparison.Ordinal) &&
                                 symbol.Name == "15 kVA");
            var panelType = new FilteredElementCollector(document)
                .OfClass(typeof(FamilySymbol))
                .Cast<FamilySymbol>()
                .First(symbol => symbol.FamilyName.Contains("Panelboard - 480V MLO", StringComparison.Ordinal) &&
                                 symbol.Name == "125 A");
            var level = new FilteredElementCollector(document)
                .OfClass(typeof(Level))
                .Cast<Level>()
                .OrderBy(candidate => candidate.Elevation)
                .First();

            FamilyInstance firstEquipment;
            FamilyInstance secondEquipment;
            Autodesk.Revit.DB.Electrical.ElectricalSystem circuit;
            using (var transaction = new Transaction(document, "Create electrical parameter-link fixture")) {
                _ = transaction.Start();
                transformerType.Activate();
                panelType.Activate();
                firstEquipment = document.Create.NewFamilyInstance(
                    XYZ.Zero,
                    transformerType,
                    level,
                    Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                secondEquipment = document.Create.NewFamilyInstance(
                    new XYZ(10, 0, 0),
                    transformerType,
                    level,
                    Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                var panel = document.Create.NewFamilyInstance(
                    new XYZ(20, 0, 0),
                    panelType,
                    level,
                    Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                document.Regenerate();
                circuit = Autodesk.Revit.DB.Electrical.ElectricalSystem.Create(
                    document,
                    new List<ElementId> { firstEquipment.Id, secondEquipment.Id },
                    Autodesk.Revit.DB.Electrical.ElectricalSystemType.PowerCircuit);
                circuit.SelectPanel(panel);
                Assert.That(firstEquipment.get_Parameter(tagInstanceGuid).Set("AHU-1"), Is.True);
                Assert.That(firstEquipment.get_Parameter(mocpGuid).Set(
                    UnitUtils.ConvertToInternalUnits(20, UnitTypeId.Amperes)), Is.True);
                Assert.That(secondEquipment.get_Parameter(mocpGuid).Set(
                    UnitUtils.ConvertToInternalUnits(30, UnitTypeId.Amperes)), Is.True);
                _ = transaction.Commit();
            }

            var profile = new ParameterLinkProfile {
                Definitions = [
                    new ParameterLinkDefinition {
                        Id = "tag-to-circuit",
                        SourceCategoryId = (int)BuiltInCategory.OST_ElectricalEquipment,
                        SourceParameter = ParameterReference.FromSharedGuid(tagInstanceGuid.ToString("D")),
                        Relationship = ParameterLinkRelationship.ElectricalEquipmentCircuits,
                        TargetParameter = ParameterReference.FromSharedGuid(tagResultGuid.ToString("D")),
                        TargetOverride = new ParameterLinkTargetOverride {
                            EnabledParameter = ParameterReference.FromSharedGuid(
                                tagOverrideEnabledGuid.ToString("D")),
                            ValueParameter = ParameterReference.FromSharedGuid(tagOverrideValueGuid.ToString("D"))
                        }
                    },
                    new ParameterLinkDefinition {
                        Id = "mocp-to-circuit",
                        SourceCategoryId = (int)BuiltInCategory.OST_ElectricalEquipment,
                        SourceParameter = ParameterReference.FromSharedGuid(mocpGuid.ToString("D")),
                        Relationship = ParameterLinkRelationship.ElectricalEquipmentCircuits,
                        TargetParameter = ParameterReference.FromSharedGuid(mocpResultGuid.ToString("D")),
                        TargetOverride = new ParameterLinkTargetOverride {
                            EnabledParameter = ParameterReference.FromSharedGuid(
                                mocpOverrideEnabledGuid.ToString("D")),
                            ValueParameter = ParameterReference.FromSharedGuid(mocpOverrideValueGuid.ToString("D"))
                        },
                        Reducer = ParameterLinkReducer.Max
                    }
                ],
                Assignments = [
                    new ParameterLinkAssignment {
                        Id = "tag-equipment",
                        DefinitionId = "tag-to-circuit",
                        SourceElementUniqueIds = [firstEquipment.UniqueId]
                    },
                    new ParameterLinkAssignment {
                        Id = "first-mocp-equipment",
                        DefinitionId = "mocp-to-circuit",
                        SourceElementUniqueIds = [firstEquipment.UniqueId]
                    },
                    new ParameterLinkAssignment {
                        Id = "second-mocp-equipment",
                        DefinitionId = "mocp-to-circuit",
                        SourceElementUniqueIds = [secondEquipment.UniqueId]
                    }
                ]
            };

            var preview = ParameterLinksEngine.Evaluate(document, profile);
            var applied = ParameterLinksService.Instance.Apply(document,
                new ParameterLinksApplyRequest(profile), false);

            var expected = UnitUtils.ConvertToInternalUnits(30, UnitTypeId.Amperes);
            Assert.Multiple(() => {
                Assert.That(preview.Issues, Is.Empty);
                Assert.That(preview.Writes, Has.Count.EqualTo(2));
                Assert.That(preview.ChangedWriteCount, Is.EqualTo(2));
                Assert.That(applied.Evaluation?.Issues, Is.Empty);
                Assert.That(applied.AppliedWriteCount, Is.EqualTo(2));
                Assert.That(applied.ProfileChanged, Is.True);
                Assert.That(circuit.get_Parameter(tagResultGuid).AsString(), Is.EqualTo("AHU-1"));
                Assert.That(circuit.get_Parameter(mocpResultGuid).AsDouble(), Is.EqualTo(expected).Within(1e-9));
            });

            // Exercise the product updater before adding this fixture's separate circuit trigger.
            CheckProfilePreview(uiApplication, document, profile, firstEquipment, circuit, tagInstanceGuid, tagResultGuid);
            updater = new ParameterLinksUpdater(uiApplication.ActiveAddInId, _ => profile, Guid.NewGuid());
            UpdaterRegistry.RegisterUpdater(updater, true);
            UpdaterRegistry.AddTrigger(updater.GetUpdaterId(), document,
                new ElementClassFilter(typeof(Autodesk.Revit.DB.Electrical.ElectricalSystem)),
                Element.GetChangeTypeAny());

            var overriddenMocp = UnitUtils.ConvertToInternalUnits(45, UnitTypeId.Amperes);
            using (var transaction = new Transaction(document, "Set circuit overrides")) {
                _ = transaction.Start();
                Assert.That(circuit.get_Parameter(tagOverrideValueGuid).Set("MANUAL-TAG"), Is.True);
                Assert.That(circuit.get_Parameter(tagOverrideEnabledGuid).Set(1), Is.True);
                Assert.That(circuit.get_Parameter(mocpOverrideValueGuid).Set(overriddenMocp), Is.True);
                Assert.That(circuit.get_Parameter(mocpOverrideEnabledGuid).Set(1), Is.True);
                _ = transaction.Commit();
            }

            Assert.Multiple(() => {
                Assert.That(circuit.get_Parameter(tagResultGuid).AsString(), Is.EqualTo("MANUAL-TAG"));
                Assert.That(circuit.get_Parameter(mocpResultGuid).AsDouble(),
                    Is.EqualTo(overriddenMocp).Within(1e-9));
            });

            var overridePreview = ParameterLinksEngine.Evaluate(document, profile);
            Assert.Multiple(() => {
                Assert.That(overridePreview.Issues, Is.Empty);
                Assert.That(overridePreview.Writes, Has.All.Matches<ParameterLinkWrite>(write =>
                    write.OverrideApplied && write.OverrideValue != null));
                Assert.That(overridePreview.Writes.Single(write => write.DefinitionId == "tag-to-circuit")
                    .LinkedValue.StringValue, Is.EqualTo("AHU-1"));
                Assert.That(overridePreview.ChangedWriteCount, Is.Zero);
            });

            using (var transaction = new Transaction(document, "Disable circuit overrides")) {
                _ = transaction.Start();
                Assert.That(circuit.get_Parameter(tagOverrideEnabledGuid).Set(0), Is.True);
                Assert.That(circuit.get_Parameter(mocpOverrideEnabledGuid).Set(0), Is.True);
                _ = transaction.Commit();
            }

            Assert.Multiple(() => {
                Assert.That(circuit.get_Parameter(tagResultGuid).AsString(), Is.EqualTo("AHU-1"));
                Assert.That(circuit.get_Parameter(mocpResultGuid).AsDouble(), Is.EqualTo(expected).Within(1e-9));
            });
        } finally {
            if (updater != null && UpdaterRegistry.IsUpdaterRegistered(updater.GetUpdaterId()))
                UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId());
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    private static void CheckProfilePreview(UIApplication ui, Document document, ParameterLinkProfile profile,
        Element source, Element target, Guid input, Guid output) {
        var service = ParameterLinksService.Instance;
        using var tracker = new DocumentTracker(ui);
        OperationMonitor.Attach(ui.Application);
        var ownUpdater = !service.Detail(document, false).Status.UpdaterRegistered;
        if (ownUpdater) service.Initialize(ui.ActiveAddInId, tracker);
        try {
            Assert.That(service.Detail(document, false).Status.ActiveAssignmentCount, Is.Positive);
            using (var watch = OperationMonitor.Watch(idsOf: document)) {
                var disabled = profile with { Assignments = profile.Assignments.Select(a => a with { Enabled = false }).ToList() };
                var active = watch.Preview(() => {
                    using var transaction = new Transaction(document, "Disable links for preview");
                    transaction.Start();
                    Assert.That(new ParameterLinksProfileStorage().Write(document, disabled), Is.True);
                    Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
                    return service.Detail(document, false).Status.ActiveAssignmentCount;
                });
                Assert.That(active, Is.Zero);
                Assert.That(watch.Changes.Any(c => c.RolledBack && c.Ids!.Modified.Contains(document.ProjectInformation.Id.Value())), Is.True);
                Assert.That(watch.RecoveryUncertain, Is.False);
            }
            // No Detail call here. A refresh would repair a missing trigger and hide the regression.
            foreach (var tag in new[] { "AFTER-PREVIEW", "AHU-1" }) {
                using var change = new Transaction(document, "Change source after rollback");
                change.Start();
                Assert.That(source.get_Parameter(input).Set(tag), Is.True);
                Assert.That(change.Commit(), Is.EqualTo(TransactionStatus.Committed));
                Assert.That(target.get_Parameter(output).AsString(), Is.EqualTo(tag));
            }
        } finally { if (ownUpdater) service.Shutdown(); }
    }

    [Test]
    public void Empty_and_malformed_profiles_fail_closed_as_structured_issues() {
        var empty = ParameterLinksEngine.Validate(new ParameterLinkProfile());
        var malformed = ParameterLinksEngine.Validate(new ParameterLinkProfile {
            Definitions = [new ParameterLinkDefinition {
                Id = "broken",
                SourceCategoryId = (int)BuiltInCategory.OST_ProjectInformation,
                SourceParameter = null!,
                Relationship = (ParameterLinkRelationship)999,
                TargetParameter = null!,
                Reducer = (ParameterLinkReducer)999
            }],
            Assignments = [new ParameterLinkAssignment {
                Id = "broken-assignment",
                DefinitionId = "broken"
            }]
        });

        Assert.Multiple(() => {
            Assert.That(empty.Select(issue => issue.Code), Does.Contain("DefinitionsRequired"));
            Assert.That(malformed.Select(issue => issue.Code), Does.Contain("SourceParameterRequired"));
            Assert.That(malformed.Select(issue => issue.Code), Does.Contain("TargetParameterRequired"));
            Assert.That(malformed.Select(issue => issue.Code), Does.Contain("RelationshipUnsupported"));
            Assert.That(malformed.Select(issue => issue.Code), Does.Contain("ReducerUnsupported"));
        });
    }

    [Test]
    public void Same_storage_different_specs_are_rejected(UIApplication uiApplication) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["parameterLinks"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var sourceGuid = Guid.NewGuid();
        var targetGuid = Guid.NewGuid();
        try {
            BindParameter(document, "_PE_ParameterLinks_Integer", sourceGuid, SpecTypeId.Int.Integer);
            BindParameter(document, "_PE_ParameterLinks_YesNo", targetGuid, SpecTypeId.Boolean.YesNo);
            using (var transaction = new Transaction(document, "Seed incompatible parameter-link values")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(7), Is.True);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).Set(0), Is.True);
                _ = transaction.Commit();
            }

            var evaluation = ParameterLinksEngine.Evaluate(document, new ParameterLinkProfile {
                Definitions = [new ParameterLinkDefinition {
                    Id = "integer-to-yes-no",
                    SourceCategoryId = (int)BuiltInCategory.OST_ProjectInformation,
                    SourceParameter = ParameterReference.FromSharedGuid(sourceGuid.ToString("D")),
                    Relationship = ParameterLinkRelationship.SameElement,
                    TargetParameter = ParameterReference.FromSharedGuid(targetGuid.ToString("D")),
                    Reducer = ParameterLinkReducer.First
                }],
                Assignments = [new ParameterLinkAssignment {
                    Id = "all-project-info",
                    DefinitionId = "integer-to-yes-no"
                }]
            });

            Assert.Multiple(() => {
                Assert.That(evaluation.Issues.Select(issue => issue.Code), Does.Contain("IncompatibleParameters"));
                Assert.That(evaluation.Writes, Is.Empty);
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void Updater_rolls_back_all_link_writes_when_a_later_write_fails(
        UIApplication uiApplication
    ) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["parameterLinks"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var sourceGuid = Guid.NewGuid();
        var targetGuid = Guid.NewGuid();
        ParameterLinksUpdater? updater = null;

        try {
            BindParameter(document, "_PE_ParameterLinks_AtomicSource", sourceGuid, SpecTypeId.Number);
            BindParameter(document, "_PE_ParameterLinks_AtomicTarget", targetGuid, SpecTypeId.Number);

            ViewSheet firstSheet;
            ViewSheet secondSheet;
            using (var transaction = new Transaction(document, "Seed updater rollback fixture")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(1), Is.True);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).Set(0), Is.True);
                firstSheet = ViewSheet.Create(document, ElementId.InvalidElementId);
                secondSheet = ViewSheet.Create(document, ElementId.InvalidElementId);
                firstSheet.SheetNumber = "PE-A100";
                secondSheet.SheetNumber = "PE-A200";
                secondSheet.Name = "Initial source";
                _ = transaction.Commit();
            }

            var sheetName = secondSheet.get_Parameter(BuiltInParameter.SHEET_NAME);
            var sheetNumber = secondSheet.get_Parameter(BuiltInParameter.SHEET_NUMBER);
            Assert.That(sheetName, Is.Not.Null);
            Assert.That(sheetNumber, Is.Not.Null);
            var profile = new ParameterLinkProfile {
                Definitions = [
                    new ParameterLinkDefinition {
                        Id = "first-successful-write",
                        SourceCategoryId = (int)BuiltInCategory.OST_ProjectInformation,
                        SourceParameter = ParameterReference.FromSharedGuid(sourceGuid.ToString("D")),
                        Relationship = ParameterLinkRelationship.SameElement,
                        TargetParameter = ParameterReference.FromSharedGuid(targetGuid.ToString("D"))
                    },
                    new ParameterLinkDefinition {
                        Id = "later-rejected-write",
                        SourceCategoryId = (int)BuiltInCategory.OST_Sheets,
                        SourceParameter = ParameterReference.FromIdentity(
                            ParameterIdentityFactory.FromParameter(sheetName!)),
                        Relationship = ParameterLinkRelationship.SameElement,
                        TargetParameter = ParameterReference.FromIdentity(
                            ParameterIdentityFactory.FromParameter(sheetNumber!))
                    }
                ],
                Assignments = [
                    new ParameterLinkAssignment {
                        Id = "project-info",
                        DefinitionId = "first-successful-write",
                        SourceElementUniqueIds = [document.ProjectInformation.UniqueId]
                    },
                    new ParameterLinkAssignment {
                        Id = "second-sheet",
                        DefinitionId = "later-rejected-write",
                        SourceElementUniqueIds = [secondSheet.UniqueId]
                    }
                ]
            };

            updater = new ParameterLinksUpdater(uiApplication.ActiveAddInId, _ => profile, Guid.NewGuid());
            UpdaterRegistry.RegisterUpdater(updater, true);
            UpdaterRegistry.AddTrigger(
                updater.GetUpdaterId(),
                document,
                new ElementCategoryFilter(BuiltInCategory.OST_ProjectInformation),
                Element.GetChangeTypeAny());
            UpdaterRegistry.AddTrigger(
                updater.GetUpdaterId(),
                document,
                new ElementCategoryFilter(BuiltInCategory.OST_Sheets),
                Element.GetChangeTypeAny());

            using (var transaction = new Transaction(document, "Trigger atomic parameter links")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(99), Is.True);
                secondSheet.Name = firstSheet.SheetNumber;
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            Assert.Multiple(() => {
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).AsDouble(), Is.EqualTo(99));
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).AsDouble(), Is.Zero);
                Assert.That(secondSheet.Name, Is.EqualTo(firstSheet.SheetNumber));
                Assert.That(secondSheet.SheetNumber, Is.EqualTo("PE-A200"));
            });

            UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId());
            var owner = ParameterLinkProfile.Owner;
            const string raw = "unreadable parameter-links profile";
            using (var seed = new Transaction(document, "Seed unreadable parameter-links profile")) {
                _ = seed.Start();
                Assert.That(new ParameterLinksProfileStorage().Write(document, profile), Is.True);
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(raw), Is.True);
                Assert.That(seed.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            using var isolated = new OwnerBlobRecoveryFixture();
            var service = ParameterLinksService.Instance;
            var request = new ParameterLinksApplyRequest(profile, Reconcile: true);
            var plan = service.Apply(document, request, preview: true);
            Assert.That(plan.Evaluation!.Issues, Is.Empty);
            Assert.That(plan.Evaluation.ChangedWriteCount, Is.EqualTo(2));
            Assert.That(plan.Replacement, Is.Not.Null);

            var backup = Path.Combine(isolated.Root, "model-recovery", "owner-parameter-links",
                plan.Replacement!.RawUtf8Sha256 + ".txt");
            Assert.That(File.Exists(backup), Is.False);

            var sealedRequest = request with { Replacement = plan.Replacement };
            var rejected = service.Apply(document, sealedRequest, preview: false);
            Assert.Multiple(() => {
                Assert.That(rejected.Evaluation!.Issues.Any(issue => issue.Code is "WriteFailed" or "WriteRejected"), Is.True);
                Assert.That(rejected.ProfileChanged, Is.False);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).AsDouble(), Is.Zero);
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).AsString(), Is.EqualTo(raw));
                Assert.That(File.ReadAllText(backup), Is.EqualTo(raw));
                // ADR 0057 rule 3: the backup is durable before the replacement can commit.
            });
            Assert.That(service.Apply(document, sealedRequest with { Reconcile = false }, preview: false).ProfileChanged, Is.True);
        } finally {
            if (updater != null && UpdaterRegistry.IsUpdaterRegistered(updater.GetUpdaterId()))
                UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId());
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void Stored_profile_and_same_element_reconcile_round_trip_in_project(
        UIApplication uiApplication
    ) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["parameterLinks"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var sourceGuid = Guid.NewGuid();
        var targetGuid = Guid.NewGuid();
        ParameterLinksUpdater? updater = null;

        try {
            BindParameter(document, "_PE_ParameterLinks_Source", sourceGuid, SpecTypeId.Number);
            BindParameter(document, "_PE_ParameterLinks_Target", targetGuid, SpecTypeId.Number);

            using (var transaction = new Transaction(document, "Seed parameter-link values")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(42.5), Is.True);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).Set(0), Is.True);
                _ = transaction.Commit();
            }

            var profile = new ParameterLinkProfile {
                Definitions = [new ParameterLinkDefinition {
                    Id = "project-info-number",
                    SourceCategoryId = (int)BuiltInCategory.OST_ProjectInformation,
                    SourceParameter = ParameterReference.FromSharedGuid(sourceGuid.ToString("D")),
                    Relationship = ParameterLinkRelationship.SameElement,
                    TargetParameter = ParameterReference.FromSharedGuid(targetGuid.ToString("D")),
                    Reducer = ParameterLinkReducer.First
                }],
                Assignments = [new ParameterLinkAssignment {
                    Id = "all-project-info",
                    DefinitionId = "project-info-number"
                }]
            };

            var storage = new ParameterLinksProfileStorage();
            using (var transaction = new Transaction(document, "Store parameter-links profile")) {
                _ = transaction.Start();
                Assert.That(storage.Write(document, profile), Is.True);
                _ = transaction.Commit();
            }

            var read = storage.Read(document);
            var preview = ParameterLinksEngine.Evaluate(document, read.Profile!);
            ParameterLinkEvaluation appliedEvaluation;
            int applied;
            using (var transaction = new Transaction(document, "Reconcile parameter links")) {
                _ = transaction.Start();
                (appliedEvaluation, applied) = ParameterLinksEngine.Reconcile(document, read.Profile!);
                _ = transaction.Commit();
            }

            var projectName = document.ProjectInformation.get_Parameter(BuiltInParameter.PROJECT_NAME);
            Assert.That(projectName, Is.Not.Null);
            var blockedProfile = profile with {
                Definitions = [..profile.Definitions, new ParameterLinkDefinition {
                    Id = "incompatible-project-name",
                    SourceCategoryId = (int)BuiltInCategory.OST_ProjectInformation,
                    SourceParameter = ParameterReference.FromSharedGuid(sourceGuid.ToString("D")),
                    Relationship = ParameterLinkRelationship.SameElement,
                    TargetParameter = ParameterReference.FromIdentity(
                        ParameterIdentityFactory.FromParameter(projectName!)),
                    Reducer = ParameterLinkReducer.First
                }],
                Assignments = [..profile.Assignments, new ParameterLinkAssignment {
                    Id = "blocked-project-name",
                    DefinitionId = "incompatible-project-name"
                }]
            };
            ParameterLinkEvaluation blockedEvaluation;
            int blockedApplied;
            using (var transaction = new Transaction(document, "Reject partial reconcile")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(51.5), Is.True);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).Set(0), Is.True);
                (blockedEvaluation, blockedApplied) = ParameterLinksEngine.Reconcile(document, blockedProfile);
                // Read the attempted reconcile before the registered product updater runs at transaction commit.
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).AsDouble(), Is.Zero);
                _ = transaction.RollBack();
            }

            Assert.Multiple(() => {
                Assert.That(blockedEvaluation.Issues.Select(issue => issue.Code),
                    Does.Contain("IncompatibleParameters"));
                Assert.That(blockedApplied, Is.Zero);
            });

            updater = new ParameterLinksUpdater(uiApplication.ActiveAddInId, _ => profile, Guid.NewGuid());
            UpdaterRegistry.RegisterUpdater(updater, true);
            UpdaterRegistry.AddTrigger(
                updater.GetUpdaterId(),
                document,
                new ElementCategoryFilter(BuiltInCategory.OST_ProjectInformation),
                Element.GetChangeTypeAny());
            using (var transaction = new Transaction(document, "Change linked source")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(sourceGuid).Set(73.25), Is.True);
                _ = transaction.Commit();
            }

            using (var transaction = new Transaction(document, "Override linked target")) {
                _ = transaction.Start();
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).Set(11), Is.True);
                _ = transaction.Commit();
            }

            var profileParameter = document.ProjectInformation.get_Parameter(
                ParameterLinkProfile.Owner.Guid);
            Assert.Multiple(() => {
                Assert.That(read.Error, Is.Null);
                Assert.That(read.HasStoredProfile, Is.True);
                Assert.That(read.Profile?.Definitions, Has.Count.EqualTo(1));
                Assert.That(profileParameter, Is.Not.Null);
                Assert.That(profileParameter.IsShared, Is.True);
                Assert.That(profileParameter.UserModifiable, Is.False);
                Assert.That(preview.ChangedWriteCount, Is.EqualTo(1));
                Assert.That(preview.Issues, Is.Empty);
                Assert.That(applied, Is.EqualTo(1));
                Assert.That(appliedEvaluation.Issues, Is.Empty);
                Assert.That(document.ProjectInformation.get_Parameter(targetGuid).AsDouble(), Is.EqualTo(73.25));
            });

            var owner = ParameterLinkProfile.Owner;
            var raw = $$$"""{"owner":"parameter-links","version":{{{owner.Version}}},"data":{"definitions":[],"test":"{{{Guid.NewGuid():N}}}"}}""";
            var parameter = document.ProjectInformation.get_Parameter(owner.Guid);
            void Plant(string text) {
                using var transaction = new Transaction(document, "Plant unreadable parameter-links profile");
                _ = transaction.Start();
                Assert.That(parameter.Set(text), Is.True);
                _ = transaction.Commit();
            }
            Plant(raw);

            var service = ParameterLinksService.Instance;
            var request = new ParameterLinksApplyRequest(profile, Reconcile: false);
            var old = storage.Read(document);
            var plan = service.Apply(document, request, preview: true);
            Assert.That(plan.Replacement, Is.EqualTo(old.Replacement));
            Assert.That(plan.Replacement?.Status, Is.EqualTo(OwnerBlobStatus.Invalid));
            Assert.That(plan.Evaluation!.Issues, Is.Empty);
            Assert.That(plan.ProfileChanged, Is.False);
            Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).AsString(), Is.EqualTo(raw));
            using var isolated = new OwnerBlobRecoveryFixture();
            var state = isolated.Root;
            var fingerprint = plan.Replacement!.RawUtf8Sha256;
            var backup = Path.Combine(state, "model-recovery", "owner-parameter-links", fingerprint + ".txt");

            Assert.That(File.Exists(backup), Is.False);
            Assert.That(() => service.Apply(document, request, preview: false),
                Throws.InvalidOperationException.With.Message.Contains("Preview before"));
            var sealedRequest = request with { Replacement = plan.Replacement };
            var changed = raw.Replace("\"definitions\":[]", "\"definitions\":{}");
            Plant(changed);
            Assert.That(() => service.Apply(document, sealedRequest, preview: false),
                Throws.InvalidOperationException.With.Message.Contains("changed since replacement"));
            Assert.That(parameter.AsString(), Is.EqualTo(changed));
            Assert.That(Directory.GetFileSystemEntries(state), Is.Empty);
            Plant(raw);
            Assert.That(service.Apply(document, sealedRequest, preview: false).ProfileChanged, Is.True);
            Assert.That(File.ReadAllBytes(backup), Is.EqualTo(System.Text.Encoding.UTF8.GetBytes(raw)));
            Assert.That(storage.Read(document).Profile?.Definitions.Single().Id, Is.EqualTo("project-info-number"));
        } finally {
            if (updater != null && UpdaterRegistry.IsUpdaterRegistered(updater.GetUpdaterId()))
                UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId());
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    private static void BindParameter(
        Document document,
        string name,
        Guid guid,
        ForgeTypeId dataType,
        params BuiltInCategory[] categories
    ) {
        var definition = RevitFamilyFixtureHarness.CreateSharedParameterDefinition(
            document,
            new SharedDefinitionSpec(
                name,
                dataType,
                "ParameterLinks",
                "Parameter Links behavior fixture.",
                guid));
        var result = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(
            document,
            definition,
            true,
            GroupTypeId.Data,
            categories.Length == 0 ? [BuiltInCategory.OST_ProjectInformation] : categories);
        Assert.That(result.BindingSucceeded, Is.True);
    }
}
