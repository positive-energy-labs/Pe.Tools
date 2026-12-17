using System.Globalization;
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

        /// <summary>ECMAScript Number::toString(10): the shortest round-tripping digits, laid out by the spec's exponent rules.</summary>
        internal static string Number(double v) {
            if (double.IsNaN(v) || double.IsInfinity(v))
                throw new ArgumentException("Proposal numbers must be finite.");
            if (v == 0) return "0";
            if (v < 0) return "-" + Number(-v);
            string digits = "";
            var exponent = 0;
            for (var precision = 1; precision <= 17; precision++) {
                var e = v.ToString("E" + (precision - 1), CultureInfo.InvariantCulture);
                if (double.Parse(e, CultureInfo.InvariantCulture) != v && precision < 17) continue;
                var mark = e.IndexOf('E');
                digits = e.Substring(0, mark).Replace(".", "").TrimEnd('0');
                exponent = int.Parse(e.Substring(mark + 1), CultureInfo.InvariantCulture);
                break;
            }
            var k = digits.Length;
            var n = exponent + 1;
            if (k <= n && n <= 21) return digits + new string('0', n - k);
            if (0 < n && n <= 21) return digits.Substring(0, n) + "." + digits.Substring(n);
            if (-6 < n && n <= 0) return "0." + new string('0', -n) + digits;
            var exp = n - 1;
            var mantissa = k == 1 ? digits : digits.Substring(0, 1) + "." + digits.Substring(1);
            return mantissa + "e" + (exp < 0 ? "-" : "+") + Math.Abs(exp).ToString(CultureInfo.InvariantCulture);
        }
    }
}
