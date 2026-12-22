namespace Pe.Shared.RevitData;


public interface IObserved {
    string DocumentKey { get; }
    long? Revision { get; }
}

public interface IEvidenced<out TEvidence> where TEvidence : class, IObserved {
    TEvidence Evidence { get; }
}
