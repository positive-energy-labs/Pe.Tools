using System.Globalization;
using System.Numerics;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Space;

[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceProposalEditKind {
    [EnumMember(Value = "move")] Move,
    [EnumMember(Value = "remove")] Remove,
    [EnumMember(Value = "replace")] Replace,
    [EnumMember(Value = "add")] Add
}

[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceProposalProfileKind {
    [EnumMember(Value = "round")] Round,
    [EnumMember(Value = "rect")] Rect
}

public sealed record SpaceProposalSubject(Placement Placement, string UniqueId);

public sealed record SpaceProposalProfile(
    SpaceProposalProfileKind Kind,
    double? DiameterFt = null,
    double? WidthFt = null,
    double? HeightFt = null,
    IReadOnlyList<double>? Up = null
);

public sealed record SpaceProposalRun(IReadOnlyList<double> Start, IReadOnlyList<double> End, SpaceProposalProfile Profile);

public sealed record SpaceProposalBox(
    IReadOnlyList<double> Center,
    IReadOnlyList<double> AxisX,
    IReadOnlyList<double> AxisY,
    IReadOnlyList<double> AxisZ,
    IReadOnlyList<double> HalfSize
);

public sealed record SpaceProposalShape(string Category, SpaceProposalRun? Run = null, SpaceProposalBox? Box = null);

public sealed record SpaceProposalEdit(
    string Id,
    SpaceProposalEditKind Kind,
    SpaceProposalSubject? Subject = null,
    IReadOnlyList<double>? Delta = null,
    SpaceProposalShape? Shape = null
);

public sealed record SpaceProposals(IReadOnlyList<SpaceProposalEdit> Edits) {
    public string CanonicalJson() {
        var token = JToken.FromObject(this, JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        var builder = new StringBuilder();
        Jcs.Write(token, builder);
        return builder.ToString();
    }

    public string Sha256() {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(new UTF8Encoding(false).GetBytes(this.CanonicalJson()));
        var chars = new StringBuilder(hash.Length * 2);
        foreach (var b in hash) chars.Append(b.ToString("x2", CultureInfo.InvariantCulture));
        return chars.ToString();
    }

    internal static class Jcs {
        internal static void Write(JToken token, StringBuilder o) {
            switch (token.Type) {
                case JTokenType.Object:
                    o.Append('{');
                    var first = true;
                    foreach (var p in ((JObject)token).Properties()
                                 .Where(p => p.Value.Type != JTokenType.Null)
                                 .OrderBy(p => p.Name, StringComparer.Ordinal)) {
                        if (!first) o.Append(',');
                        first = false;
                        String(p.Name, o);
                        o.Append(':');
                        Write(p.Value, o);
                    }
                    o.Append('}');
                    return;
                case JTokenType.Array:
                    o.Append('[');
                    var i = 0;
                    foreach (var item in (JArray)token) {
                        if (i++ > 0) o.Append(',');
                        Write(item, o);
                    }
                    o.Append(']');
                    return;
                case JTokenType.String:
                    String(token.Value<string>()!, o);
                    return;
                case JTokenType.Integer:
                    o.Append(Number(token.Value<double>()));
                    return;
                case JTokenType.Float:
                    o.Append(Number(token.Value<double>()));
                    return;
                case JTokenType.Boolean:
                    o.Append(token.Value<bool>() ? "true" : "false");
                    return;
                case JTokenType.Null:
                    o.Append("null");
                    return;
                default:
                    throw new ArgumentException($"JCS cannot canonicalize a {token.Type} token.");
            }
        }

        private static void String(string s, StringBuilder o) {
            o.Append('"');
            foreach (var c in s) {
                switch (c) {
                    case '"': o.Append("\\\""); break;
                    case '\\': o.Append("\\\\"); break;
                    case '\b': o.Append("\\b"); break;
                    case '\f': o.Append("\\f"); break;
                    case '\n': o.Append("\\n"); break;
                    case '\r': o.Append("\\r"); break;
                    case '\t': o.Append("\\t"); break;
                    default:
                        if (c < 0x20) o.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else o.Append(c);
                        break;
                }
            }
            o.Append('"');
        }

        internal static string Number(double v) {
            if (double.IsNaN(v) || double.IsInfinity(v))
                throw new ArgumentException("Proposal numbers must be finite.");
            if (v == 0) return "0";
            if (v < 0) return "-" + Number(-v);
            var (digits, n) = Shortest(v);
            var k = digits.Length;
            if (k <= n && n <= 21) return digits + new string('0', n - k);
            if (0 < n && n <= 21) return digits.Substring(0, n) + "." + digits.Substring(n);
            if (-6 < n && n <= 0) return "0." + new string('0', -n) + digits;
            var exp = n - 1;
            var mantissa = k == 1 ? digits : digits.Substring(0, 1) + "." + digits.Substring(1);
            return mantissa + "e" + (exp < 0 ? "-" : "+") + Math.Abs(exp).ToString(CultureInfo.InvariantCulture);
        }

        private static (string Digits, int N) Shortest(double v) {
            var bits = BitConverter.DoubleToInt64Bits(v);
            var biased = (int)((bits >> 52) & 0x7FF);
            var fraction = bits & ((1L << 52) - 1);
            var f = biased == 0 ? fraction : fraction | (1L << 52);
            var e = biased == 0 ? -1074 : biased - 1075;
            BigInteger num = f, den = BigInteger.One;
            if (e >= 0) num <<= e; else den <<= -e;
            var lowGap = fraction == 0 && biased > 1 ? 1 : 2;
            var inclusive = (f & 1) == 0;
            var four = new BigInteger(4);

            var n = (int)Math.Floor(Math.Log10(v)) + 1;
            while (Compare(num, den, BigInteger.One, n - 1) < 0) n--;
            while (Compare(num, den, BigInteger.One, n) >= 0) n++;

            for (var k = 1; k <= 17; k++) {
                var scale = n - k;
                var top = scale >= 0 ? num : num * BigInteger.Pow(10, -scale);
                var bottom = scale >= 0 ? den * BigInteger.Pow(10, scale) : den;
                var q = BigInteger.DivRem(top, bottom, out var r);
                var up = q + 1;
                var downIn = !q.IsZero && Within(q, scale);
                var upIn = Within(up, scale);
                if (!downIn && !upIn) continue;
                var side = (r * 2).CompareTo(bottom);
                var pick = downIn && upIn ? (side < 0 || (side == 0 && q.IsEven) ? q : up) : downIn ? q : up;
                var text = pick.ToString(CultureInfo.InvariantCulture);
                return (text.TrimEnd('0'), n + text.Length - k);
            }
            throw new InvalidOperationException($"No round-tripping decimal of 17 digits or fewer for {v:R}.");

            bool Within(BigInteger s, int scale) {
                var lowCmp = CompareQuarters(s, scale, four * f - lowGap);
                var highCmp = CompareQuarters(s, scale, four * f + 2);
                return inclusive ? lowCmp >= 0 && highCmp <= 0 : lowCmp > 0 && highCmp < 0;
            }

            int CompareQuarters(BigInteger s, int scale, BigInteger c) {
                var left = s * four;
                var right = c;
                if (scale >= 0) left *= BigInteger.Pow(10, scale); else right *= BigInteger.Pow(10, -scale);
                if (e >= 0) right <<= e; else left <<= -e;
                return left.CompareTo(right);
            }
        }

        private static int Compare(BigInteger a, BigInteger b, BigInteger m, int p) =>
            p >= 0 ? a.CompareTo(b * m * BigInteger.Pow(10, p)) : (a * BigInteger.Pow(10, -p)).CompareTo(b * m);
    }
}
