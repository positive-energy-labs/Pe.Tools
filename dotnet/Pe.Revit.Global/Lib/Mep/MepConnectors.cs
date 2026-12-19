using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Global.Lib.Mep;

internal static class MepConnectors {
    internal readonly record struct PeerClassification(DuctPeer Peer, IReadOnlyList<Connector> WalkablePeers);

    internal static IEnumerable<Connector> Physical(Element element, Domain domain) {
        var manager = element switch {
            MEPCurve curve => curve.ConnectorManager,
            FamilyInstance instance => instance.MEPModel?.ConnectorManager,
            _ => null
        };
        if (manager is null) return [];
        var list = new List<Connector>();
        foreach (Connector connector in manager.Connectors)
            if (connector.Domain == domain && connector.ConnectorType is ConnectorType.End or ConnectorType.Curve)
                list.Add(connector);
        list.Sort((a, b) => a.Id.CompareTo(b.Id));
        return list;
    }

    internal static IEnumerable<Connector> Peers(Connector connector, Domain domain) =>
        connector.AllRefs.Cast<Connector>()
            .Where(other => other.Domain == domain &&
                other.ConnectorType is ConnectorType.End or ConnectorType.Curve && other.Owner.Id != connector.Owner.Id)
            .OrderBy(other => other.Owner.Id.Value())
            .ThenBy(other => other.Id);

    /// <summary>
    ///     Single native peer classifier for element build, `from` walk, and `systems` growth.
    ///     Distinguishes positively vacant (`IsConnected == false`), walkable element peers,
    ///     unresolved connections (`IsConnected == true` with no surviving End/Curve peer),
    ///     and excluded peers (End/Curve peer outside the walkable categories).
    /// </summary>
    internal static PeerClassification Classify(
        Connector connector,
        Domain domain,
        Func<Element, bool> isWalkable,
        Func<Connector, IEnumerable<Connector>>? readPeers = null
    ) {
        if (readPeers is null && !connector.IsConnected) return new(DuctPeer.Vacant, []);
        var source = readPeers is not null ? readPeers(connector) : Peers(connector, domain);
        var all = source
            .Where(other => other.Owner.Id != connector.Owner.Id &&
                other.ConnectorType is ConnectorType.End or ConnectorType.Curve)
            .OrderBy(other => other.Owner.Id.Value())
            .ThenBy(other => other.Id)
            .ToList();
        if (!connector.IsConnected && all.Count == 0) return new(DuctPeer.Vacant, []);
        if (all.Count == 0) return new(DuctPeer.Unresolved, []);
        var walkable = all.Where(other => isWalkable(other.Owner)).ToList();
        if (walkable.Count > 0)
            return new(DuctPeer.Element(walkable[0].Owner.Id.Value(), walkable[0].Id), walkable);
        return new(DuctPeer.Excluded(all[0].Owner.Id.Value(), all[0].Id), []);
    }
}
