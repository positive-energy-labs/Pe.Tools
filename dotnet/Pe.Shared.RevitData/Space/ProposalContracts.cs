using System.Globalization;
using System.Numerics;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Space;

/// <summary>What one proposed spatial edit does to the observed world.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceProposalEditKind {
    /// <summary>Rigidly moves an observed subject: its verified geometry under <see cref="SpaceProposalEdit.Delta" />.</summary>
    [EnumMember(Value = "move")] Move,
    /// <summary>Removes an observed subject from the world.</summary>
    [EnumMember(Value = "remove")] Remove,
    /// <summary>Removes an observed subject and puts <see cref="SpaceProposalEdit.Shape" /> in its place, keeping its identity.</summary>
    [EnumMember(Value = "replace")] Replace,
    /// <summary>Adds <see cref="SpaceProposalEdit.Shape" /> to the host document. It has no Revit identity.</summary>
    [EnumMember(Value = "add")] Add
}

/// <summary>Cross-section of a proposed run.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceProposalProfileKind {
    [EnumMember(Value = "round")] Round,
    [EnumMember(Value = "rect")] Rect
}

/// <summary>An observed subject an edit targets: the placement exactly as <see cref="PlacedSourceSnapshot.Placement" />
/// plus the element UniqueId in that placement's document. A UniqueId alone is never a target, so a sibling
/// placement of the same linked model stays untouched.</summary>
public sealed record SpaceProposalSubject(Placement Placement, string UniqueId);

/// <summary>Round: <see cref="DiameterFt" /> only. Rect: <see cref="WidthFt" />, <see cref="HeightFt" /> and
/// <see cref="Up" />, the host direction the height runs along (perpendicular to the run).</summary>
public sealed record SpaceProposalProfile(
    SpaceProposalProfileKind Kind,
    double? DiameterFt = null,
    double? WidthFt = null,
    double? HeightFt = null,
    IReadOnlyList<double>? Up = null
);

/// <summary>Straight proposed run between two host-feet centreline points.</summary>
public sealed record SpaceProposalRun(IReadOnlyList<double> Start, IReadOnlyList<double> End, SpaceProposalProfile Profile);

/// <summary>Oriented proposed box in host feet: orthonormal right-handed axes and positive half sizes.</summary>
/// <remarks>Not <see cref="SceneOrientedBox" />: that record serializes a defaulted <c>frame</c> the host never sends, and
/// <see cref="SceneRun" /> serializes derived facet members. Either would make <see cref="SpaceProposals.Sha256" />
/// depend on members absent from the host's request.</remarks>
public sealed record SpaceProposalBox(
    IReadOnlyList<double> Center,
    IReadOnlyList<double> AxisX,
    IReadOnlyList<double> AxisY,
    IReadOnlyList<double> AxisZ,
    IReadOnlyList<double> HalfSize
);

/// <summary>Parametric proposed shape: exactly one of <see cref="Run" /> or <see cref="Box" />. The engine tessellates it
/// into a closed solid; <see cref="Category" /> is the Revit category name it answers as (e.g. <c>Pipes</c>).</summary>
public sealed record SpaceProposalShape(string Category, SpaceProposalRun? Run = null, SpaceProposalBox? Box = null);

/// <summary>One proposed spatial edit. Move: <see cref="Subject" /> and <see cref="Delta" />. Remove: <see cref="Subject" />.
/// Replace: <see cref="Subject" /> and <see cref="Shape" />. Add: <see cref="Shape" />. <see cref="Id" /> is unique in the set
/// and every answer reference to the edit's geometry names it as <c>proposal</c>.</summary>
/// <param name="Delta">Proper rigid host-feet motion in the 16-element column-major layout of <see cref="SourceObservation.ToHost" />.</param>
public sealed record SpaceProposalEdit(
    string Id,
    SpaceProposalEditKind Kind,
    SpaceProposalSubject? Subject = null,
    IReadOnlyList<double>? Delta = null,
    SpaceProposalShape? Shape = null
);

/// <summary>A design alternative's proposed spatial edits, sent per request (<see cref="SpaceReplayRequest.Proposals" />).
/// The engine resolves them once over the retained observed evidence before any filtering, coverage or projection.
/// They never create coverage. Each subject is targeted by at most one edit.</summary>
public sealed record SpaceProposals(IReadOnlyList<SpaceProposalEdit> Edits) {
    /// <summary>
    ///     The one canonical form, echoed as <see cref="SpaceReplayProvenance.ProposalsSha256" />: RFC 8785 (JCS) of this
    ///     record serialized with <see cref="SpaceReplayProtocol.CreateJsonSettings" /> (camelCase, null members omitted, enums as
    ///     their wire strings). A host recomputes it byte for byte as <c>sha256(utf8(jcs(dropNulls(proposals))))</c> over the
    ///     object it sends: keys sorted by UTF-16 code units, no whitespace, ECMAScript number formatting.
    /// </summary>
    /// <exception cref="ArgumentException">A number is not finite; no canonical form exists.</exception>
    public string CanonicalJson() {
        var token = JToken.FromObject(this, JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        var builder = new StringBuilder();
        Jcs.Write(token, builder);
        return builder.ToString();
    }

    /// <summary>Lowercase hex SHA-256 of the UTF-8 bytes of <see cref="CanonicalJson" />.</summary>
    public string Sha256() {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(new UTF8Encoding(false).GetBytes(this.CanonicalJson()));
        var chars = new StringBuilder(hash.Length * 2);
        foreach (var b in hash) chars.Append(b.ToString("x2", CultureInfo.InvariantCulture));
        return chars.ToString();
    }

    /// <summary>RFC 8785 writer over a Newtonsoft token tree.</summary>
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

        /// <summary>
        ///     ECMAScript Number::toString(10) (RFC 8785 section 3.2.2.3): the fewest digits that read back as exactly this
        ///     double, the closest such digits when several qualify (even on a tie), laid out by the spec's exponent rules.
        ///     Exact BigInteger arithmetic, not <c>ToString("R")</c> or <c>E</c> formatting: those differ between net48 and
        ///     net8 and pick the half-to-even neighbour on dyadic midpoints such as 2^-24, which then fails to round-trip.
        /// </summary>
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

        /// <summary>Digits s (no trailing zero) and decimal exponent n with v read back from s x 10^(n - len(s)).</summary>
        private static (string Digits, int N) Shortest(double v) {
            var bits = BitConverter.DoubleToInt64Bits(v);
            var biased = (int)((bits >> 52) & 0x7FF);
            var fraction = bits & ((1L << 52) - 1);
            var f = biased == 0 ? fraction : fraction | (1L << 52);
            var e = biased == 0 ? -1074 : biased - 1075;
            // Exact value f * 2^e as Num / Den; the read-back interval is [low, high] around it, in quarters of 2^e.
            BigInteger num = f, den = BigInteger.One;
            if (e >= 0) num <<= e; else den <<= -e;
            var lowGap = fraction == 0 && biased > 1 ? 1 : 2; // below a power of two the neighbour is half as far
            var inclusive = (f & 1) == 0; // reading rounds half to even, so an even significand keeps its midpoints
            var four = new BigInteger(4);

            // n: 10^(n-1) <= v < 10^n, starting from a floating estimate and corrected exactly.
            var n = (int)Math.Floor(Math.Log10(v)) + 1;
            while (Compare(num, den, BigInteger.One, n - 1) < 0) n--;
            while (Compare(num, den, BigInteger.One, n) >= 0) n++;

            for (var k = 1; k <= 17; k++) {
                // v / 10^(n-k) = q + r / d exactly.
                var scale = n - k;
                var top = scale >= 0 ? num : num * BigInteger.Pow(10, -scale);
                var bottom = scale >= 0 ? den * BigInteger.Pow(10, scale) : den;
                var q = BigInteger.DivRem(top, bottom, out var r);
                var up = q + 1;
                var downIn = !q.IsZero && Within(q, scale);
                var upIn = Within(up, scale);
                if (!downIn && !upIn) continue;
                var side = (r * 2).CompareTo(bottom); // which neighbour is nearer v; a tie keeps the even one
                var pick = downIn && upIn ? (side < 0 || (side == 0 && q.IsEven) ? q : up) : downIn ? q : up;
                var text = pick.ToString(CultureInfo.InvariantCulture);
                return (text.TrimEnd('0'), n + text.Length - k); // up may carry into one more digit (999 -> 1000)
            }
            throw new InvalidOperationException($"No round-tripping decimal of 17 digits or fewer for {v:R}.");

            // s x 10^scale lies inside the read-back interval of v.
            bool Within(BigInteger s, int scale) {
                var lowCmp = CompareQuarters(s, scale, four * f - lowGap);
                var highCmp = CompareQuarters(s, scale, four * f + 2);
                return inclusive ? lowCmp >= 0 && highCmp <= 0 : lowCmp > 0 && highCmp < 0;
            }

            // Sign of s x 10^scale - (c / 4) x 2^e.
            int CompareQuarters(BigInteger s, int scale, BigInteger c) {
                var left = s * four;
                var right = c;
                if (scale >= 0) left *= BigInteger.Pow(10, scale); else right *= BigInteger.Pow(10, -scale);
                if (e >= 0) right <<= e; else left <<= -e;
                return left.CompareTo(right);
            }
        }

        /// <summary>Sign of a/b - m x 10^p.</summary>
        private static int Compare(BigInteger a, BigInteger b, BigInteger m, int p) =>
            p >= 0 ? a.CompareTo(b * m * BigInteger.Pow(10, p)) : (a * BigInteger.Pow(10, -p)).CompareTo(b * m);
    }
}
