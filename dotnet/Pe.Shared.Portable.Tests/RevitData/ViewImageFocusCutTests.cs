using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

/// <summary>
///     A focus is cut from the view's own plain export (no temporary crop): extent + margin in the crop frame, an export wide
///     enough to give it the asked pixels, its pixel rectangle, and a registration for exactly the cut. No Revit.
/// </summary>
[TestFixture]
public sealed class ViewImageFocusCutTests {
    // S2's fixture plan: a crop rotated 27° (crop frame bases are the rotated model axes), 1:96, outline == crop (annotation crop on).
    private const double Degrees = 27, Scale = 96;
    private static readonly double R = Degrees * Math.PI / 180;
    private static readonly (double X, double Y) Origin = (812.5, -140.25), BasisX = (Math.Cos(R), Math.Sin(R)), BasisY = (-Math.Sin(R), Math.Cos(R));
    private static readonly (double X, double Y) CropMin = (-60, -40), CropMax = (60, 40);
    private static readonly (double X, double Y) OutlineMin = (CropMin.X / Scale, CropMin.Y / Scale), OutlineMax = (CropMax.X / Scale, CropMax.Y / Scale);

    private static (double X, double Y) ToFrame(double[] model) =>
        ((model[0] - Origin.X) * BasisX.X + (model[1] - Origin.Y) * BasisX.Y, (model[0] - Origin.X) * BasisY.X + (model[1] - Origin.Y) * BasisY.Y);

    private static double[] ToModel((double X, double Y) frame) =>
        [Origin.X + frame.X * BasisX.X + frame.Y * BasisY.X, Origin.Y + frame.X * BasisX.Y + frame.Y * BasisY.Y];

    /// <summary>Model XY to delivered pixel through the registration's own corners: what a consumer does with the answer.</summary>
    private static (double U, double V) Pixel(RevitViewImageRegistration reg, double[] model) {
        double[] right = [reg.TopRight[0] - reg.TopLeft[0], reg.TopRight[1] - reg.TopLeft[1]];
        double[] down = [reg.BottomLeft[0] - reg.TopLeft[0], reg.BottomLeft[1] - reg.TopLeft[1]];
        double[] d = [model[0] - reg.TopLeft[0], model[1] - reg.TopLeft[1]];
        return ((d[0] * right[0] + d[1] * right[1]) / (right[0] * right[0] + right[1] * right[1]) * reg.Width,
            (d[0] * down[0] + d[1] * down[1]) / (down[0] * down[0] + down[1] * down[1]) * reg.Height);
    }

    /// <summary>The whole read-only chain, with Revit's export standing in as "a PNG of the outline's aspect at the asked width".</summary>
    private static (RevitViewImagePixelRect Rect, RevitViewImageRegistration Registration, int ExportWidth) Cut(
        IReadOnlyList<(double X, double Y)> frame, int requested, double marginPercent,
        (double X, double Y) outlineMin, (double X, double Y) outlineMax, (double X, double Y)? cropMin, (double X, double Y)? cropMax) {
        var focus = RevitViewImageRegistration.FocusFrame(frame, marginPercent, outlineMin, outlineMax, Scale, cropMin, cropMax)
                    ?? throw new AssertionException("focus outside");
        var width = RevitViewImageRegistration.ExportWidth(requested, outlineMin, outlineMax, Scale, focus.Min, focus.Max);
        var height = (int)Math.Round(width * (outlineMax.Y - outlineMin.Y) / (outlineMax.X - outlineMin.X));
        var (rect, refusal) = RevitViewImageRegistration.CropPixels(width, height, outlineMin, outlineMax, Scale, focus.Min, focus.Max);
        Assert.That(refusal, Is.Null);
        var cut = RevitViewImageRegistration.PixelFrame(rect!, width, height, outlineMin, outlineMax, Scale);
        var (registration, registrationRefusal) = RevitViewImageRegistration.FromCrop(rect!.Width, rect.Height, "sha", cut.Min, cut.Max, Origin, BasisX, BasisY);
        Assert.That(registrationRefusal, Is.Null, "the cut's frame is exactly its pixels, so its aspect always agrees");
        return (rect, registration!, width);
    }

    [Test]
    public void A_wall_in_the_rotated_plan_is_cut_legibly_and_registered_where_it_is() {
        // Two wall ends in model XY, inside the 27° crop.
        double[][] wall = [ToModel((-20, 5)), ToModel((10, 12))];
        var (rect, reg, exportWidth) = Cut(wall.Select(ToFrame).ToList(), 1500, 8, OutlineMin, OutlineMax, CropMin, CropMax);
        Assert.Multiple(() => {
            Assert.That(rect.Width, Is.EqualTo(1500).Within(2), "the focus gets the asked long side, not the view's");
            Assert.That(exportWidth, Is.EqualTo((int)Math.Round(1500 * 120 / (30 * 1.16))).Within(2), "exported wider so the cut is legible");
            Assert.That(Math.Atan2(reg.TopRight[1] - reg.TopLeft[1], reg.TopRight[0] - reg.TopLeft[0]) * 180 / Math.PI, Is.EqualTo(Degrees).Within(1e-6));
            foreach (var end in wall) {
                var (u, v) = Pixel(reg, end);
                Assert.That(u, Is.InRange(0d, reg.Width), "wall end lands inside the delivered image");
                Assert.That(v, Is.InRange(0d, reg.Height));
            }
            // The margin is 8% of the larger side (30 ft) on each edge: the left wall end sits 2.4 ft in from the left edge.
            Assert.That(Pixel(reg, wall[0]).U / reg.Width * (30 * 1.16), Is.EqualTo(2.4).Within(0.05));
        });
    }

    [Test]
    public void Marks_place_each_element_box_in_the_cut() {
        double[][] wall = [ToModel((-20, 5)), ToModel((10, 12))];
        var focus = RevitViewImageRegistration.FocusFrame(wall.Select(ToFrame).ToList(), 8, OutlineMin, OutlineMax, Scale, CropMin, CropMax)!.Value;
        var mark = RevitViewImageRegistration.MarkPixels([(-20, 5), (-18, 7)], focus.Min, focus.Max, 1500, 700);
        var outside = RevitViewImageRegistration.MarkPixels([(200, 5), (210, 7)], focus.Min, focus.Max, 1500, 700);
        Assert.Multiple(() => {
            Assert.That(mark, Is.Not.Null);
            Assert.That(mark!.Left, Is.EqualTo((int)Math.Floor(2.4 / 34.8 * 1500)));
            Assert.That(outside, Is.Null, "a box wholly outside the cut is omitted");
        });
    }

    [Test]
    public void The_focus_is_clipped_to_the_views_crop_because_nothing_draws_outside_it() {
        var focus = RevitViewImageRegistration.FocusFrame([(50, 30), (90, 70)], 0, (-2, -2), (2, 2), Scale, CropMin, CropMax);
        Assert.That(focus, Is.EqualTo(((50d, 30d), (60d, 40d))));
    }

    [Test]
    public void A_focus_wholly_outside_the_view_has_nothing_to_cut() =>
        Assert.That(RevitViewImageRegistration.FocusFrame([(500, 500), (510, 520)], 8, OutlineMin, OutlineMax, Scale, CropMin, CropMax), Is.Null);

    [Test]
    public void A_ten_foot_focus_in_an_800_foot_extent_still_warns_it_is_a_thumbnail() {
        // The old focus path turned annotation crop on to shrink the extent; the read-only cut cannot, so it hits the 8000 px cap and says so.
        (double X, double Y) min = (-400 / Scale, -400 / Scale), max = (400 / Scale, 400 / Scale);
        var (rect, _, exportWidth) = Cut([(-4, -4), (4, 4)], 1500, 8, min, max, null, null);
        Assert.Multiple(() => {
            Assert.That(exportWidth, Is.EqualTo(8000));
            Assert.That(rect.Width, Is.LessThan(RevitViewImageData.SmallLongSide));
            Assert.That(RevitViewImageData.SmallImageWarning(rect.Width, rect.Height, 1500), Is.Not.Null);
        });
    }
}
