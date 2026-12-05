using NUnit.Framework;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public class ViewImageVisibilityTests {
    [Test]
    public void Reasons_disclose_every_exclusion_and_do_not_call_missing_geometry_visible() {
        Assert.That(RevitViewImageVisibility.Reasons(true, true, true, true, true, true, true),
            Is.EqualTo(new[] { RevitViewImageNotDrawnReason.PhaseHidden, RevitViewImageNotDrawnReason.ElementHidden,
                RevitViewImageNotDrawnReason.CategoryHidden, RevitViewImageNotDrawnReason.OutsideCrop,
                RevitViewImageNotDrawnReason.OutsideSectionBox }));
        Assert.That(RevitViewImageVisibility.Reasons(false, false, false, false, false, false, false),
            Is.EqualTo(new[] { RevitViewImageNotDrawnReason.ElementMissing }));
        Assert.That(RevitViewImageVisibility.Reasons(true, false, false, false, false, false, false),
            Is.EqualTo(new[] { RevitViewImageNotDrawnReason.NoBoundingBox }));
        Assert.That(RevitViewImageVisibility.Reasons(true, false, false, false, true, false, false), Is.Empty);
    }
}
