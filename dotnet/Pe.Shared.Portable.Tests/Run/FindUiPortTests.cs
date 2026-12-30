using Pe.Shared.HostContracts.Run;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class FindUiPortTests {
    private static readonly string SampleId = Guid.NewGuid().ToString("D");

    [Test]
    public void Parses_focus_return_navigate_and_handoff_messages() {
        var (focusReq, focusRefusal) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"focus-return"}""",
            expectedOpenId: "7"
        );
        Assert.That(focusRefusal, Is.Null);
        Assert.That(focusReq, Is.Not.Null);
        Assert.That(focusReq!.Action, Is.EqualTo(FindUiActionKind.FocusReturn));

        var (navReq, navRefusal) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"navigate","navigate":{"viewId":1001,"elementIds":[2001,2002]},"closeOnAdmit":false}""",
            expectedOpenId: "7"
        );
        Assert.That(navRefusal, Is.Null);
        Assert.That(navReq!.Action, Is.EqualTo(FindUiActionKind.Navigate));
        Assert.That(navReq.ExpectedOpenId, Is.EqualTo("7"));
        Assert.That(navReq.CloseOnAdmit, Is.False);
        Assert.That(navReq.Navigate!.ViewId, Is.EqualTo(1001));
        Assert.That(navReq.Navigate.ElementIds, Is.EqualTo(new[] { 2001L, 2002L }));

        var (handoffReq, handoffRefusal) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"handoff","handoff":{"commandId":"ID_REVIT_FILE_SAVE"}}""",
            expectedOpenId: "7"
        );
        Assert.That(handoffRefusal, Is.Null);
        Assert.That(handoffReq!.Action, Is.EqualTo(FindUiActionKind.Handoff));
        Assert.That(handoffReq.Handoff!.CommandId, Is.EqualTo("ID_REVIT_FILE_SAVE"));
    }

    [Test]
    public void Refuses_non_ui_actions_and_invalid_arguments() {
        var (_, unknownAction) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"model-write"}""",
            expectedOpenId: "7"
        );
        Assert.That(unknownAction, Is.Not.Null);
        Assert.That(unknownAction!.Code, Is.EqualTo("UnsupportedFindUiAction"));

        var (_, badNav) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"navigate","navigate":{}}""",
            expectedOpenId: "7"
        );
        Assert.That(badNav!.Code, Is.EqualTo("InvalidRequest"));

        var (_, negativeId) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"navigate","navigate":{"viewId":-5}}""",
            expectedOpenId: "7"
        );
        Assert.That(negativeId!.Code, Is.EqualTo("InvalidRequest"));

        var (_, blankCommand) = FindUiMessageParser.Parse(
            $$$"""{"kind":"pe.find.ui","id":"{{{SampleId}}}","action":"handoff","handoff":{"commandId":"   "}}""",
            expectedOpenId: "7"
        );
        Assert.That(blankCommand!.Code, Is.EqualTo("InvalidRequest"));

        var (_, badGuid) = FindUiMessageParser.Parse(
            """{"kind":"pe.find.ui","id":"not-a-guid","action":"focus-return"}""",
            expectedOpenId: "7"
        );
        Assert.That(badGuid!.Code, Is.EqualTo("InvalidRequest"));
    }
}
