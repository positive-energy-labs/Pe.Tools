namespace Pe.Revit.Takeoff;


public enum TakeoffSource { Detector, Native }
public enum ResidueReason { Border, Crumb, Rejected, Excluded, Held, Void }

public sealed class RoomResult {
    public Pe.Revit.Partition.Room? Partition;
    public string Id = "";
    public double RawSqft;
    public double PerimeterFt;
    public double LabelX, LabelY;
    public double MeanCeilingFt;
    public List<double[]> Polygon = new();
    public List<List<double[]>> Holes = new();
    public List<string> Flags = new();
}

public sealed class ResidueResult {
    public Pe.Revit.Partition.Room? Partition;
    public string Id = "";
    public ResidueReason Reason;
    public double RawSqft;
    public double LabelX, LabelY;
    public double MeanCeilingFt;
    public List<double[]> Polygon = new();
    public List<List<double[]>> Holes = new();
}
