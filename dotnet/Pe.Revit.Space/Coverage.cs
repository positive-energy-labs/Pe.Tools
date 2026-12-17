using System.Runtime.CompilerServices;

[assembly: InternalsVisibleTo("Pe.Shared.Tests")]

namespace Pe.Revit.Space;

internal sealed class GeometryRead {
    internal bool Failed;
    internal AcquisitionReason Reason;
    internal Acquisition Finish(Placement placement, string uniqueId, int rows) => new(placement, uniqueId,
        this.Failed ? rows > 0 ? AcquisitionOutcome.Partial : AcquisitionOutcome.Failed
            : rows > 0 ? AcquisitionOutcome.Acquired : AcquisitionOutcome.Empty,
        this.Failed ? this.Reason : AcquisitionReason.None);
}
