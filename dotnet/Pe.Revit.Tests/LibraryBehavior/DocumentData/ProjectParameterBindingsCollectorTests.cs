using Pe.Revit.DocumentData.Families.Loaded.Collectors;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ProjectParameterBindingsCollectorTests {
    [Test]
    public void Project_parameter_bindings_collector_collects_filtered_duct_accessory_binding(
        UIApplication uiApplication
    ) {
        const string familyName = "_PE_DA_DuctAccessory";
        const string sharedParameterName = "_PE_DA_DuctAccessoryBinding";
        var sharedGuid = Guid.NewGuid();

        var application = uiApplication.Application;
        var outputDirectory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(
            nameof(this.Project_parameter_bindings_collector_collects_filtered_duct_accessory_binding)
        );
        var projectDocument = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        var familyDocument = RevitFamilyFixtureHarness.CreateFamilyDocument(
            application,
            BuiltInCategory.OST_DuctAccessory,
            familyName
        );

        try {
            using (var transaction = new Transaction(familyDocument, "Seed duct accessory family")) {
                _ = transaction.Start();
                _ = RevitFamilyFixtureHarness.EnsureFamilyType(familyDocument, "Primary");
                _ = transaction.Commit();
            }

            var familyPath = RevitFamilyFixtureHarness.SaveDocumentCopy(
                familyDocument,
                outputDirectory,
                "duct-accessory"
            );
            var loadedFamily = RevitFamilyFixtureHarness.LoadFamilyIntoProject(application, projectDocument, familyPath);
            Assert.That(loadedFamily, Is.Not.Null);

            var sharedDefinition = RevitFamilyFixtureHarness.CreateSharedParameterDefinition(
                projectDocument,
                new SharedDefinitionSpec(
                    sharedParameterName,
                    SpecTypeId.String.Text,
                    "DaAutomation",
                    "Project parameter bindings test.",
                    sharedGuid
                )
            );
            var bindingResult = RevitFamilyFixtureHarness.AddOrUpdateProjectParameterBinding(
                projectDocument,
                sharedDefinition,
                true,
                GroupTypeId.IdentityData,
                BuiltInCategory.OST_DuctAccessory
            );

            Assert.Multiple(() => {
                Assert.That(bindingResult.BindingSucceeded, Is.True);
                Assert.That(bindingResult.DefinitionExisted, Is.False);
            });

            var filter = new LoadedFamiliesFilter {
                CategoryNames = ["Duct Accessories"]
            };

            var bindings = ProjectParameterBindingsCollector.Collect(
                projectDocument,
                filter,
                projection: new RevitDataProjectionRequest { View = RevitDataResultView.Full }
            );

            var collectedBinding = bindings.Entries
                .SingleOrDefault(entry => string.Equals(entry.Definition.Identity.Name, sharedParameterName, StringComparison.Ordinal));

            Assert.Multiple(() => {
                Assert.That(collectedBinding, Is.Not.Null);
                Assert.That(collectedBinding!.BindingKind, Is.EqualTo(ProjectParameterBindingKind.Instance));
                Assert.That(collectedBinding.Definition.Identity.SharedGuid, Is.EqualTo(sharedGuid.ToString("D")));
                Assert.That(collectedBinding.CategoryNames, Is.EqualTo(new[] { "Duct Accessories" }));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            RevitFamilyFixtureHarness.CloseDocument(projectDocument);
        }
    }
}
