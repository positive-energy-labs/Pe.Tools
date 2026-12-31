using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.CompilerServices;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Pe.Revit.Json;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class CollectibleJsonEnumWireTests {
    private static IReadOnlyList<Type> ReloadableEnumMemberTypes() {
        Assembly[] assemblies = [
            typeof(EditRefusalCode).Assembly,
            typeof(SpaceReplayQuestionKind).Assembly,
            typeof(DuctShape).Assembly,
            typeof(RunMode).Assembly
        ];
        return assemblies
            .Distinct()
            .SelectMany(a => a.GetTypes())
            .Where(t => t.IsEnum && t.GetFields(BindingFlags.Public | BindingFlags.Static)
                .Any(f => f.IsDefined(typeof(EnumMemberAttribute), false)))
            .OrderBy(t => t.FullName, StringComparer.Ordinal)
            .ToArray();
    }

    [Test]
    public void Wire_matches_RevitDataJson_and_roundtrips_every_EnumMember_enum() {
        var enums = ReloadableEnumMemberTypes();
        Assert.That(enums, Has.Count.GreaterThanOrEqualTo(35),
            "Expected Pe.ContractSchemas, Pe.Space, Pe.Shared.RevitData, and Pe.Shared.HostContracts EnumMember enums.");
        Assert.That(enums, Does.Contain(typeof(EditRefusalCode)));
        Assert.That(enums, Does.Contain(typeof(ParameterLinkRelationship)));
        Assert.That(enums, Does.Contain(typeof(DuctFittingMethod)));
        Assert.That(enums, Does.Contain(typeof(DuctReadState)));
        Assert.That(enums, Does.Contain(typeof(DuctFamilyKind)));
        Assert.That(enums, Does.Contain(typeof(PlacementBuildMode)));
        Assert.That(enums, Does.Contain(typeof(PlacementBuildAction)));
        Assert.That(enums, Does.Contain(typeof(PlacementBuildState)));
        Assert.That(enums, Does.Contain(typeof(PlacementFailureKind)));

        var mismatches = new List<string>();
        foreach (var enumType in enums) {
            foreach (var value in Enum.GetValues(enumType)) {
                var expected = JsonConvert.SerializeObject(value, RevitDataJson.Wire);
                var actual = CollectibleJson.Serialize(value, enumType, CollectibleJson.Wire);
                if (!string.Equals(actual, expected, StringComparison.Ordinal)) {
                    mismatches.Add($"{enumType.Name}.{value}: expected {expected} got {actual}");
                    continue;
                }
                var roundtrip = typeof(CollectibleJson)
                    .GetMethod(nameof(CollectibleJson.Deserialize))!
                    .MakeGenericMethod(enumType)
                    .Invoke(null, [actual, CollectibleJson.Wire]);
                if (!Equals(roundtrip, value))
                    mismatches.Add($"{enumType.Name}.{value}: roundtrip of {actual} gave {roundtrip}");
            }
        }
        Assert.That(mismatches, Is.Empty, string.Join(Environment.NewLine, mismatches.Take(20)));
    }

    [Test]
    public void Wire_roundtrips_nullable_EnumMember_inside_ParameterValueEditResult() {
        var edit = new ParameterValueEditResult(0, false, "A value is required for Double parameter 'Flow'.",
            Code: EditRefusalCode.InvalidValue, CauseCode: null);
        var wire = CollectibleJson.Serialize(edit, edit.GetType(), CollectibleJson.Wire);
        Assert.That(wire, Does.Contain("\"code\":\"invalid-value\""));
        Assert.That(wire, Does.Not.Contain("InvalidValue"));
        var parsed = CollectibleJson.Deserialize<ParameterValueEditResult>(wire, CollectibleJson.Wire);
        Assert.That(parsed, Is.Not.Null);
        Assert.That(parsed!.Code, Is.EqualTo(EditRefusalCode.InvalidValue));
        Assert.That(parsed.CauseCode, Is.Null);
    }

    [Test]
    public void Default_deserializes_request_EnumMember_tokens_used_by_RevitScriptContext_Arg() {
        Assert.That(CollectibleJson.Deserialize<PlacementBuildAction>("\"solve\""), Is.EqualTo(PlacementBuildAction.Solve));
        Assert.That(CollectibleJson.Deserialize<DuctFittingMethod>("\"pe-server\""), Is.EqualTo(DuctFittingMethod.PeServer));
        Assert.That(CollectibleJson.Deserialize<DuctFamilyKind>("\"round-elbow\""), Is.EqualTo(DuctFamilyKind.RoundElbow));
        var req = CollectibleJson.Deserialize<PlacementBuildRequest>(
            """{"action":"convert","level":"Level 1","mode":"automatic"}""");
        Assert.That(req, Is.Not.Null);
        Assert.That(req!.Action, Is.EqualTo(PlacementBuildAction.Convert));
        Assert.That(req.Mode, Is.EqualTo(PlacementBuildMode.Automatic));
    }

    [Test]
    public async Task CsMemberDispatcher_deserializes_request_EnumMember_tokens() {
        var registry = new CsMemberRegistry();
        PlacementBuildRequest? seenBuild = null;
        DuctFamilyPatchRequest? seenPatch = null;
        var buildId = registry.Register<PlacementBuildRequest, string>("cs:Pe.Test.Build", r => { seenBuild = r; return "ok"; }).Descriptor.MemberId;
        var patchId = registry.Register<DuctFamilyPatchRequest, string>("cs:Pe.Test.Patch", r => { seenPatch = r; return "ok"; }).Descriptor.MemberId;
        var dispatcher = new CsMemberDispatcher(registry);
        await dispatcher.InvokeAsync(buildId,
            Newtonsoft.Json.Linq.JToken.Parse("""{"action":"keep","level":"L1","mode":"automatic"}"""), null, null!);
        await dispatcher.InvokeAsync(patchId,
            Newtonsoft.Json.Linq.JToken.Parse("""{"family":"Elbow","kind":"round-elbow"}"""), null, null!);
        Assert.That(seenBuild!.Action, Is.EqualTo(PlacementBuildAction.Keep));
        Assert.That(seenBuild.Mode, Is.EqualTo(PlacementBuildMode.Automatic));
        Assert.That(seenPatch!.Kind, Is.EqualTo(DuctFamilyKind.RoundElbow));
    }

    [Test]
    public void Unannotated_enums_stay_numeric_in_Default_and_named_in_Wire() {
        Assert.That(CollectibleJson.Serialize(DayOfWeek.Wednesday), Is.EqualTo("3"));
        Assert.That(CollectibleJson.Deserialize<DayOfWeek>("3"), Is.EqualTo(DayOfWeek.Wednesday));
        Assert.That(CollectibleJson.Serialize(DayOfWeek.Wednesday, CollectibleJson.Wire), Is.EqualTo("\"Wednesday\""));
        Assert.That(CollectibleJson.Deserialize<DayOfWeek>("\"Wednesday\"", CollectibleJson.Wire), Is.EqualTo(DayOfWeek.Wednesday));
    }

    [Test]
    public void Annotated_enum_rejects_numeric_values_and_numeric_strings() {
        Assert.Throws<System.Text.Json.JsonException>(() =>
            CollectibleJson.Deserialize<EditRefusalCode>("9", CollectibleJson.Wire));
        Assert.Throws<System.Text.Json.JsonException>(() =>
            CollectibleJson.Deserialize<EditRefusalCode>("\"9\"", CollectibleJson.Wire));
        Assert.Throws<System.Text.Json.JsonException>(() =>
            CollectibleJson.Deserialize<EditRefusalCode>("\"not-a-code\"", CollectibleJson.Wire));
        Assert.Throws<System.Text.Json.JsonException>(() =>
            CollectibleJson.Serialize((EditRefusalCode)999, CollectibleJson.Wire));
    }

    [Test]
    public void Annotated_enum_dictionary_keys_match_RevitDataJson_and_roundtrip() {
        var map = new Dictionary<EditRefusalCode, string> {
            [EditRefusalCode.InvalidValue] = "bad",
            [EditRefusalCode.ReadOnly] = "locked"
        };
        var expected = JsonConvert.SerializeObject(map, RevitDataJson.Wire);
        var actual = CollectibleJson.Serialize(map, map.GetType(), CollectibleJson.Wire);
        Assert.That(actual, Is.EqualTo("{\"invalid-value\":\"bad\",\"read-only\":\"locked\"}"));
        Assert.That(actual, Is.EqualTo(expected));
        var back = CollectibleJson.Deserialize<Dictionary<EditRefusalCode, string>>(actual, CollectibleJson.Wire);
        Assert.That(back, Is.EqualTo(map));
    }

    [Test]
    public void Wire_preserves_collectible_enum_assembly_unloadability() {
        var weak = SerializeCollectibleEnumAndDrop();
        for (var i = 0; i < 10 && weak.IsAlive; i++) {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
        }
        Assert.That(weak.IsAlive, Is.False, "CollectibleJson.Wire must not root a collectible enum assembly.");
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference SerializeCollectibleEnumAndDrop() {
        var asm = AssemblyBuilder.DefineDynamicAssembly(
            new AssemblyName("CollectibleEnumUnloadProbe"), AssemblyBuilderAccess.RunAndCollect);
        var mod = asm.DefineDynamicModule("Main");
        var eb = mod.DefineEnum("ProbeCode", TypeAttributes.Public, typeof(int));
        var field = eb.DefineLiteral("KebabCase", 1);
        var attrCtor = typeof(EnumMemberAttribute).GetConstructor(Type.EmptyTypes)!;
        var valProp = typeof(EnumMemberAttribute).GetProperty(nameof(EnumMemberAttribute.Value))!;
        field.SetCustomAttribute(new CustomAttributeBuilder(attrCtor, [], [valProp], ["kebab-case"]));
        var enumType = eb.CreateType()!;
        Assert.That(enumType.IsCollectible, Is.True);

        var value = Enum.ToObject(enumType, 1);
        var wire = CollectibleJson.Serialize(value, enumType, CollectibleJson.Wire);
        Assert.That(wire, Is.EqualTo("\"kebab-case\""));
        var back = typeof(CollectibleJson)
            .GetMethod(nameof(CollectibleJson.Deserialize))!
            .MakeGenericMethod(enumType)
            .Invoke(null, [wire, CollectibleJson.Wire]);
        Assert.That(back, Is.EqualTo(value));
        return new WeakReference(asm, trackResurrection: true);
    }
}
