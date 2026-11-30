using SharpVectors.Converters;
using SharpVectors.Dom;
using SharpVectors.Renderers.Wpf;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Xml;

namespace Pe.App.Commands.Palette.CommandPalette;

internal static class CapabilityIconDecoder {
    internal static BitmapSource Decode(byte[] bytes, bool isSvg) {
        using var stream = new MemoryStream(bytes, writable: false);
        if (isSvg) return DecodeSvg(stream);

        var frame = BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnDemand).Frames[0];
        if (frame.PixelWidth is < 1 or > 1024 || frame.PixelHeight is < 1 or > 1024)
            throw new InvalidDataException("Catalog icon dimensions exceed the decode limit.");
        var converted = new FormatConvertedBitmap(frame, PixelFormats.Bgra32, null, 0);
        var stride = frame.PixelWidth * 4;
        var pixels = new byte[stride * frame.PixelHeight];
        converted.CopyPixels(pixels, stride, 0);
        return BitmapSource.Create(frame.PixelWidth, frame.PixelHeight, 96, 96, PixelFormats.Bgra32, null, pixels, stride);
    }

    private static BitmapSource DecodeSvg(Stream stream) {
        var xmlSettings = new XmlReaderSettings {
            DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 256 * 1024
        };
        using (var xml = XmlReader.Create(stream, xmlSettings)) {
            var elements = 0;
            while (xml.Read()) {
                if (xml.Depth > 32 || xml.NodeType == XmlNodeType.ProcessingInstruction)
                    throw new InvalidDataException("The SVG icon exceeds the static artwork limits.");
                if (xml.NodeType != XmlNodeType.Element) continue;
                if (elements == 0 && (xml.LocalName != "svg" || xml.NamespaceURI != "http://www.w3.org/2000/svg"))
                    throw new InvalidDataException("The catalog icon has no SVG root.");
                // Limit recursive expansion and keep the renderer away from active or embedded documents.
                if (++elements > 512 || xml.LocalName is "script" or "foreignObject" or "image" or "feImage"
                    or "use" or "filter" or "pattern" or "mask" or "color-profile")
                    throw new InvalidDataException("The SVG icon uses unsupported artwork features.");
                while (xml.MoveToNextAttribute()) {
                    if (xml.LocalName is "href" or "src" or "base" ||
                        xml.LocalName.StartsWith("on", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("The SVG icon contains a link or an event handler.");
                    if (xml.LocalName == "style") RequireLocalStyles(xml.Value);
                }
                xml.MoveToElement();
                if (xml.LocalName == "style") {
                    using var style = xml.ReadSubtree();
                    _ = style.Read();
                    RequireLocalStyles(style.ReadElementContentAsString());
                }
            }
        }

        stream.Position = 0;
        xmlSettings.IgnoreProcessingInstructions = true;
        using var source = XmlReader.Create(stream, xmlSettings);
        using var reader = new FileSvgReader(new WpfDrawingSettings {
            IncludeRuntime = false, EnsureViewboxSize = true, TextAsGeometry = true,
            ExternalResourcesAccessMode = ExternalResourcesAccessModes.ThrowError, CanUseBitmap = false
        });
        var drawing = reader.Read(source) ?? throw new InvalidDataException("The SVG icon has no drawing.");
        const int size = 48;
        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
            context.DrawRectangle(new DrawingBrush(drawing) { Stretch = Stretch.Uniform }, null, new Rect(0, 0, size, size));
        var bitmap = new RenderTargetBitmap(size, size, 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(visual);
        return bitmap;
    }

    private static void RequireLocalStyles(string css) {
        // This renderer version can load font sources from CSS at-rules.
        if (css.Contains('@') || css.Contains('\\'))
            throw new InvalidDataException("The SVG icon uses CSS at-rules or escapes.");
    }
}
