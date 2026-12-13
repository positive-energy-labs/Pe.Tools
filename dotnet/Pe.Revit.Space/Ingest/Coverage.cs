using System.Runtime.CompilerServices;

[assembly: InternalsVisibleTo("Pe.Shared.Tests")]

namespace Pe.Revit.Space;

internal sealed class GeometryRead {
    internal bool Failed;
    internal bool Outside;
    internal AcquisitionReason Reason;
    internal Acquisition Finish(Placement placement, string uniqueId, int rows) => new(placement, uniqueId,
        this.Failed ? rows > 0 ? AcquisitionOutcome.Partial : AcquisitionOutcome.Failed
            : rows > 0 ? AcquisitionOutcome.Acquired : this.Outside ? AcquisitionOutcome.OutsideScope : AcquisitionOutcome.Empty,
        this.Failed ? this.Reason : AcquisitionReason.None);
}
