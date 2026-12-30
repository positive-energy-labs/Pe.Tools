using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[Description("Where a set of model points sits against a view's model crop. Outside means it can never draw under that view's image.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitCropCoverage {
    Inside,
    Crossing,
    Outside
}

[Description("Why a view image carries no RevitViewImageRegistration.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RevitViewImageRegistrationRefusal {
    NoCrop,
    NoImage,
    DegenerateCrop,
    AspectDisagrees,
    CropOutsideImage
}

public sealed record RevitViewImagePixelRect(int Left, int Top, int Width, int Height);

[Description(
    "Where the PNG sits in the model: model XY (feet) of the image's top-left, top-right and bottom-left pixel\n" +
    "corners, so a rotated crop stays honest. ImageSha256 binds it to exactly this file.\nWhen absent, RegistrationRefusal says why.\n            ")]
public record RevitViewImageRegistration(
    int Width,
    int Height,
    string ImageSha256,
    double[] TopLeft,
    double[] TopRight,
    double[] BottomLeft
) {
    public static RevitCropCoverage Coverage(
        IEnumerable<double[]> points,
        (double X, double Y) min, (double X, double Y) max,
        (double X, double Y) origin, (double X, double Y) basisX, (double X, double Y) basisY
    ) {
        var local = points.Select(p => (X: (p[0] - origin.X) * basisX.X + (p[1] - origin.Y) * basisX.Y,
            Y: (p[0] - origin.X) * basisY.X + (p[1] - origin.Y) * basisY.Y)).ToList();
        if (local.Count == 0) throw new ArgumentException("no points to place against the crop", nameof(points));
        const double tolerance = 1e-6;
        if (local.All(p => p.X >= min.X - tolerance && p.X <= max.X + tolerance && p.Y >= min.Y - tolerance && p.Y <= max.Y + tolerance))
            return RevitCropCoverage.Inside;
        return local.All(p => p.X < min.X) || local.All(p => p.X > max.X) || local.All(p => p.Y < min.Y) || local.All(p => p.Y > max.Y)
            ? RevitCropCoverage.Outside
            : RevitCropCoverage.Crossing;
    }

    public static (RevitViewImagePixelRect? Rect, RevitViewImageRegistrationRefusal? Refusal) CropPixels(int width, int height,
        (double X, double Y) outlineMin, (double X, double Y) outlineMax, double scale, (double X, double Y) cropMin, (double X, double Y) cropMax) {
        double minX = outlineMin.X * scale, maxY = outlineMax.Y * scale, w = (outlineMax.X - outlineMin.X) * scale, h = (outlineMax.Y - outlineMin.Y) * scale;
        if (width <= 0 || height <= 0 || w <= 0 || h <= 0 || cropMax.X <= cropMin.X || cropMax.Y <= cropMin.Y)
            return (null, RevitViewImageRegistrationRefusal.DegenerateCrop);
        var expectedHeight = width * h / w;
        if (Math.Abs(height - expectedHeight) > Math.Max(2, expectedHeight * 0.005)) return (null, RevitViewImageRegistrationRefusal.AspectDisagrees);
        double left = (cropMin.X - minX) / w * width, right = (cropMax.X - minX) / w * width;
        double top = (maxY - cropMax.Y) / h * height, bottom = (maxY - cropMin.Y) / h * height;
        if (left < -2 || top < -2 || right > width + 2 || bottom > height + 2) return (null, RevitViewImageRegistrationRefusal.CropOutsideImage);
        int l = Math.Max(0, (int)Math.Round(left)), t = Math.Max(0, (int)Math.Round(top));
        int r = Math.Min(width, (int)Math.Round(right)), b = Math.Min(height, (int)Math.Round(bottom));
        return r - l < 1 || b - t < 1 ? (null, RevitViewImageRegistrationRefusal.DegenerateCrop) : (new RevitViewImagePixelRect(l, t, r - l, b - t), null);
    }

    public static int ExportWidth(int requested, (double X, double Y) outlineMin, (double X, double Y) outlineMax, double scale,
        (double X, double Y) cropMin, (double X, double Y) cropMax) =>
        (int)Math.Min(8000, Math.Round(requested * Math.Max(1, (outlineMax.X - outlineMin.X) * scale / (cropMax.X - cropMin.X))));

    public static (RevitViewImageRegistration? Registration, RevitViewImageRegistrationRefusal? Refusal) FromCrop(
        int width, int height, string imageSha256,
        (double X, double Y) min, (double X, double Y) max,
        (double X, double Y) origin, (double X, double Y) basisX, (double X, double Y) basisY
    ) {
        double cropW = max.X - min.X, cropH = max.Y - min.Y;
        if (width <= 0 || height <= 0 || cropW <= 0 || cropH <= 0) return (null, RevitViewImageRegistrationRefusal.DegenerateCrop);
        // FOOTGUN: Aspect alone misses shifted extents when annotations lie outside the crop.
        var expectedHeight = width * cropH / cropW;
        if (Math.Abs(height - expectedHeight) > Math.Max(2, expectedHeight * 0.005))
            return (null, RevitViewImageRegistrationRefusal.AspectDisagrees);
        double[] Model(double x, double y) => [
            origin.X + x * basisX.X + y * basisY.X,
            origin.Y + x * basisX.Y + y * basisY.Y
        ];
        return (new RevitViewImageRegistration(width, height, imageSha256,
            Model(min.X, max.Y), Model(max.X, max.Y), Model(min.X, min.Y)), null);
    }
}
