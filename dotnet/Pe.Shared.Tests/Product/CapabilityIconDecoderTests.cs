using NUnit.Framework;
using Pe.App.Commands.Palette.CommandPalette;
using System.IO;
using System.Text;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Xml;

namespace Pe.Shared.Tests.Product;

[Apartment(ApartmentState.STA)]
public sealed class CapabilityIconDecoderTests {
    [Test]
    public void SvgPaintsBothHalvesOfTheIcon() {
        const string svg = """
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
              <path fill="#ff00ff" d="M0 0h12v24H0z"/>
              <path fill="#00ffff" d="M12 0h12v24H12z"/>
            </svg>
            """;
        var icon = CapabilityIconDecoder.Decode(Encoding.UTF8.GetBytes(svg), isSvg: true);
        Assert.That(Pixel(icon, 12, 24), Is.EqualTo(0xffff00ffu));
        Assert.That(Pixel(icon, 36, 24), Is.EqualTo(0xff00ffffu));
    }

    [Test]
    public void PngPreservesTheRasterPixel() {
        using var stream = new MemoryStream();
        var bitmap = BitmapSource.Create(1, 1, 96, 96, PixelFormats.Bgra32, null, new byte[] { 0, 0, 255, 255 }, 4);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        encoder.Save(stream);
        Assert.That(Pixel(CapabilityIconDecoder.Decode(stream.ToArray(), isSvg: false), 0, 0), Is.EqualTo(0xffff0000u));
    }

    [TestCase("<script/>")]
    [TestCase("<image href='file:///X:/probe'/>")]
    [TestCase("<path onclick='void(0)'/>")]
    [TestCase("<style>@import url(file:///X:/probe);</style>")]
    public void SvgRefusesActiveAndExternalContent(string child) =>
        Assert.Throws<InvalidDataException>(() => CapabilityIconDecoder.Decode(
            Encoding.UTF8.GetBytes($"<svg xmlns='http://www.w3.org/2000/svg'>{child}</svg>"), isSvg: true));

    [Test]
    public void SvgRefusesDtd() =>
        Assert.Throws<XmlException>(() => CapabilityIconDecoder.Decode(Encoding.UTF8.GetBytes(
            "<!DOCTYPE svg [<!ENTITY test SYSTEM 'file:///X:/probe'>]><svg xmlns='http://www.w3.org/2000/svg'/>"),
            isSvg: true));

    private static uint Pixel(BitmapSource icon, int x, int y) {
        var pixel = new byte[4];
        new FormatConvertedBitmap(icon, PixelFormats.Bgra32, null, 0)
            .CopyPixels(new Int32Rect(x, y, 1, 1), pixel, 4, 0);
        return BitConverter.ToUInt32(pixel);
    }
}
