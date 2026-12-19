using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData.Placement;

namespace Pe.Revit.Placement;

/// <summary>Pre-mutation document snapshot used to measure actual post-rollback residue and draft retention.</summary>
internal sealed record PlacementResidueSnapshot(
    HashSet<long> PreRealDuctIds,
    HashSet<long> PreFittingIds,
    HashSet<long> PrePlaceholderIds,
    Guid? PriorDraftGeneration,
    string[] PriorPlaceholderUniqueIds,
    HashSet<long> PreUnconnectedTerminalIds
);

/// <summary>
///     Single-owner placement build coordinator used by both <see cref="DuctPlacer.ExecuteBuild" /> and the native
///     <c>placement.build</c> bridge op. Decodes the intent once (<see cref="PlacementBuildPlan" />) before any
///     transaction, then enforces the pre-mutation live target recheck, Settled Decision #1 rollback/keep semantics,
///     FE #3 lookalike preservation (never touches unstamped placeholders), and FE #4 terminal loop refusal.
/// </summary>
internal static class PlacementBuildExecutor {
    /// <summary>Decodes the request's intent once and runs every pre-mutation guard; the plan is what the snapshot and
    /// the write read. Returns a refusal (and no plan) when any guard fails.</summary>
    internal static PlacementBuildOutcome? Preflight(Document doc, PlacementBuildRequest request, out PlacementBuildPlan? plan) {
        plan = null;
        var docKey = PeDocumentIdentity.KeyOf(doc).Value;
        var level = TK.TryResolveLevel(doc, request.Level);
        PlacementBuildPlan decoded;
        try { decoded = PlacementBuildPlan.Of(request); }
        catch (PlacementIntentException ex) {
            return Unchecked(doc, docKey, request, level != null, PlacementFailureKind.TargetInvalid, $"Invalid intent: {ex.Message}");
        }
        if (Guard(doc, docKey, decoded, level, out _, out _) is { } refusal) return refusal;
        plan = decoded;
        return null;
    }

    /// <summary>The one guard sequence: read-only document, request shape, live target recheck, draft generation.</summary>
    private static PlacementBuildOutcome? Guard(
        Document doc,
        string docKey,
        PlacementBuildPlan plan,
        Level? level,
        out PlacementTargetRecheck recheck,
        out SolveDto? activeDraft
    ) {
        var request = plan.Request;
        recheck = NotPerformed(docKey, request, level != null, "Live target recheck not performed.");
        activeDraft = SafeReadDraft(doc);
        if (doc.IsReadOnly)
            return Unchecked(doc, docKey, request, level != null, PlacementFailureKind.ReadOnlyDocument,
                "The document is read-only. Open a writable document to execute placement builds.");
        if (PlacementBuildRules.ValidateRequestShape(request) is { } shapeError)
            return Unchecked(doc, docKey, request, level != null, PlacementFailureKind.TargetInvalid, shapeError);
        string? generationMismatch;
        (recheck, generationMismatch) = RecheckTargets(doc, docKey, plan, level, activeDraft);
        var (kind, reason) = !recheck.Passed
            ? (PlacementFailureKind.TargetInvalid, recheck.Reason ?? "Live target recheck failed.")
            : generationMismatch is not null ? (PlacementFailureKind.StaleDraft, generationMismatch) : (PlacementFailureKind.None, null);
        return reason is null
            ? null
            : PlacementBuildRules.RefusedOutcome(request.Action, request.Mode, docKey, FormatGeneration(activeDraft), FormatGeneration(activeDraft), recheck,
                kind, reason, blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0, report: reason);
    }

    /// <summary>A recheck that did not run: never passed, nothing resolved beyond what was read.</summary>
    internal static PlacementTargetRecheck NotPerformed(string docKey, PlacementBuildRequest request, bool levelResolved, string reason) =>
        new(Passed: false,
            DocumentKey: docKey,
            DocumentMatched: string.IsNullOrWhiteSpace(request.ExpectedDocumentKey)
                             || string.Equals(docKey, request.ExpectedDocumentKey!.Trim(), StringComparison.Ordinal),
            LevelResolved: levelResolved,
            SystemResolved: false,
            CheckedTerminals: Array.Empty<PlacementCheckedTerminal>(),
            Reason: reason);

    private static PlacementBuildOutcome Unchecked(
        Document doc,
        string docKey,
        PlacementBuildRequest request,
        bool levelResolved,
        PlacementFailureKind kind,
        string reason
    ) => PlacementBuildRules.RefusedOutcome(
        request.Action, request.Mode, docKey, FormatGeneration(SafeReadDraft(doc)), checkedGeneration: null,
        NotPerformed(docKey, request, levelResolved, reason), kind, reason, blocker: null,
        draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0, report: "REFUSED: " + reason);

    internal static PlacementResidueSnapshot CaptureResidueSnapshot(Document doc, PlacementBuildPlan plan) {
        var preDucts = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_DuctCurves)
            .WhereElementIsNotElementType()
            .Select(e => e.Id.Value())
            .ToHashSet();
        var preFittings = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_DuctFitting)
            .WhereElementIsNotElementType()
            .Select(e => e.Id.Value())
            .ToHashSet();
        var prePlaceholders = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_PlaceHolderDucts)
            .WhereElementIsNotElementType()
            .Select(e => e.Id.Value())
            .ToHashSet();

        Guid? priorGeneration = null;
        var priorPlaceholderUniqueIds = Array.Empty<string>();
        if (DraftIdentity.HasPlaceholderDraft(doc)) {
            priorGeneration = DraftIdentity.Read(doc)?.Generation;
            priorPlaceholderUniqueIds = DraftIdentity.Members(doc)
                .Select(e => e.UniqueId)
                .OrderBy(u => u, StringComparer.Ordinal)
                .ToArray();
        }

        var freeTerminals = new HashSet<long>();
        foreach (var tid in CollectTargetTerminalIds(doc, plan, out _)) {
            if (doc.GetElement(tid.ToElementId()) is FamilyInstance fi
                && Draft.TerminalConnector(fi) is { } connector
                && !connector.IsConnected)
                _ = freeTerminals.Add(tid);
        }

        return new PlacementResidueSnapshot(preDucts, preFittings, prePlaceholders, priorGeneration, priorPlaceholderUniqueIds, freeTerminals);
    }

    internal static (bool DraftRetained, int ResidueCount, string? LiveGeneration) MeasurePostRollback(
        Document doc,
        PlacementResidueSnapshot snapshot
    ) {
        var newDucts = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_DuctCurves)
            .WhereElementIsNotElementType()
            .Count(e => !snapshot.PreRealDuctIds.Contains(e.Id.Value()));
        var newFittings = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_DuctFitting)
            .WhereElementIsNotElementType()
            .Count(e => !snapshot.PreFittingIds.Contains(e.Id.Value()));
        var newPlaceholders = new FilteredElementCollector(doc)
            .OfCategory(BuiltInCategory.OST_PlaceHolderDucts)
            .WhereElementIsNotElementType()
            .Count(e => !snapshot.PrePlaceholderIds.Contains(e.Id.Value()));
        var newlyConnected = 0;
        foreach (var tid in snapshot.PreUnconnectedTerminalIds) {
            if (doc.GetElement(tid.ToElementId()) is FamilyInstance fi
                && Draft.TerminalConnector(fi) is { IsConnected: true })
                newlyConnected++;
        }

        var liveDraft = SafeReadDraft(doc);
        var liveGeneration = FormatGeneration(liveDraft);
        var draftRetained = snapshot.PriorDraftGeneration is { } expectedGen
            ? DraftIdentity.HasPlaceholderDraft(doc)
              && liveDraft?.Generation == expectedGen
              && snapshot.PriorPlaceholderUniqueIds.All(uid => doc.GetElement(uid) is Duct { IsPlaceholder: true })
            : DraftIdentity.HasPlaceholderDraft(doc);

        return (draftRetained, newDucts + newFittings + newPlaceholders + newlyConnected, liveGeneration);
    }

    internal static PlacementBuildOutcome Execute(
        DuctPlacer placer,
        Document doc,
        Level level,
        PlacementBuildPlan plan
    ) {
        var request = plan.Request;
        var docKey = PeDocumentIdentity.KeyOf(doc).Value;
        if (Guard(doc, docKey, plan, level, out var recheck, out var activeDraft) is { } refusal) return refusal;

        var snapshot = CaptureResidueSnapshot(doc, plan);
        // The draft the guard read and pinned (request.ExpectedGeneration): what a replacing action replaced.
        var checkedGeneration = FormatGeneration(activeDraft);
        try {
            return request.Action switch {
                PlacementBuildAction.Solve => ExecuteSolve(placer, docKey, plan, checkedGeneration, recheck),
                PlacementBuildAction.Convert => ExecuteConvert(placer, doc, level, docKey, plan, checkedGeneration, recheck),
                PlacementBuildAction.Keep => ExecuteKeep(placer, doc, docKey, request, checkedGeneration, recheck),
                _ => throw new PlacementRefusedException($"Unsupported placement build action '{request.Action}'.",
                    failureKind: PlacementFailureKind.TargetInvalid)
            };
        } catch (PlacementRefusedException ex) {
            var (draftRetained, residueCount, liveGeneration) = MeasurePostRollback(doc, snapshot);
            var kind = ex.FailureKind != PlacementFailureKind.None
                ? ex.FailureKind
                : PlacementBuildRules.ClassifyFailure(ex.Message, ex.Blocker);
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, liveGeneration, checkedGeneration, recheck,
                kind, ex.Message, ex.Blocker, draftRetained, residueCount, ex.Message);
        } catch (Exception ex) {
            var (draftRetained, residueCount, liveGeneration) = MeasurePostRollback(doc, snapshot);
            var kind = PlacementBuildRules.ClassifyFailure(ex.Message);
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, liveGeneration, checkedGeneration, recheck,
                kind, ex.Message, blocker: null, draftRetained, residueCount, ex.Message);
        }
    }

    private static PlacementBuildOutcome ExecuteSolve(
        DuctPlacer placer,
        string docKey,
        PlacementBuildPlan plan,
        string? checkedGeneration,
        PlacementTargetRecheck recheck
    ) {
        // ValidateRequestShape refused a Solve without intent before the guard passed.
        var (solved, report) = placer.SolveDraft(plan.Intent!);
        return PlacementBuildRules.DraftedOutcome(
            plan.Request.Mode,
            docKey,
            solved.Generation.ToString("D"),
            checkedGeneration,
            recheck,
            clearanceVerified: solved.Incomplete == null,
            report: report);
    }

    private static PlacementBuildOutcome ExecuteConvert(
        DuctPlacer placer,
        Document doc,
        Level level,
        string docKey,
        PlacementBuildPlan plan,
        string? checkedGeneration,
        PlacementTargetRecheck recheck
    ) {
        if (plan.Request.Mode == PlacementBuildMode.Automatic) {
            // Settled Decision #1 (Automatic): success atomically converts + keeps; failure rolls back with zero residue.
            var (solved, keptElements, keepProof, report) = DraftUnit.Run(doc, "Placement automatic build", () => {
                var sb = new StringBuilder();
                if (plan.Intent is { } spec) {
                    var lines = new List<string>();
                    Action<string> say = line => { sb.AppendLine(line); lines.Add(line); };
                    var intent = TK.ParseIntent(doc, spec, level);
                    foreach (var w in intent.Warnings) say("WARN " + w);
                    var drafted = placer.SolveDraftCore(intent, say, lines);
                    if (drafted.Incomplete != null)
                        throw new PlacementRefusedException(
                            "Incomplete draft. " + drafted.Incomplete,
                            failureKind: drafted.IncompleteFailureKind != PlacementFailureKind.None
                                ? drafted.IncompleteFailureKind
                                : PlacementFailureKind.UnresolvedCheck,
                            blocker: drafted.IncompleteBlocker);
                }
                var (convertedSolve, _, convertReport) = placer.ConvertDraftDetailed();
                sb.Append(convertReport);
                var (kept, proof, keepReport) = placer.KeepConvertedDetailed();
                sb.AppendLine(keepReport);
                return (convertedSolve, kept, proof, sb.ToString());
            });

            var (ids, uids) = ExtractElementIdentities(keptElements);
            return PlacementBuildRules.KeptOutcome(
                PlacementBuildAction.Convert,
                PlacementBuildMode.Automatic,
                docKey,
                solved.Generation.ToString("D"),
                checkedGeneration,
                recheck,
                ids,
                uids,
                keepProof,
                report: report);
        }

        // Settled Decision #1 (Manual): converts strictly the existing draft; success stays replaceable until Keep;
        // failure retains the exact editable draft with zero residue.
        var (solveDto, owned, commitReport) = DraftUnit.Run(doc, "Placement commit", placer.ConvertDraftDetailed);
        var (placedIds, placedUids) = ExtractElementIdentities(owned);
        return PlacementBuildRules.ConvertedOutcome(
            docKey,
            solveDto.Generation.ToString("D"),
            checkedGeneration,
            recheck,
            placedIds,
            placedUids,
            commitReport);
    }

    private static PlacementBuildOutcome ExecuteKeep(
        DuctPlacer placer,
        Document doc,
        string docKey,
        PlacementBuildRequest request,
        string? checkedGeneration,
        PlacementTargetRecheck recheck
    ) {
        // Keep proves the increment (members, joints, geometry, clearance) before it releases ownership; a refusal
        // rolls the unit back and leaves the increment recorded and replaceable.
        var (kept, proof, report) = DraftUnit.Run(doc, "Placement keep", placer.KeepConvertedDetailed);
        var (ids, uids) = ExtractElementIdentities(kept);
        return PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Keep,
            request.Mode,
            docKey,
            checkedGeneration,
            checkedGeneration,
            recheck,
            ids,
            uids,
            proof,
            report: report);
    }

    private static (PlacementTargetRecheck Recheck, string? GenerationMismatch) RecheckTargets(
        Document doc,
        string docKey,
        PlacementBuildPlan plan,
        Level? level,
        SolveDto? activeDraft
    ) {
        var request = plan.Request;
        var intent = plan.Intent;
        var hasIntent = intent != null;
        var intentConnect = intent?.Connect ?? true;

        MechanicalSystemType? system = null;
        if (intent != null)
            system = TK.TryResolveSystem(doc, intent.System);
        else if (activeDraft != null)
            system = doc.GetElement(activeDraft.SystemTypeId.ToElementId()) as MechanicalSystemType;

        var requireSystem = request.Action != PlacementBuildAction.Keep && (hasIntent || activeDraft != null);
        var terminalIds = CollectTargetTerminalIds(doc, plan, out var draftBranchByTerminal);
        var checkedTerminals = new List<PlacementCheckedTerminal>(terminalIds.Count);

        foreach (var tid in terminalIds) {
            if (doc.GetElement(tid.ToElementId()) is not FamilyInstance fi) {
                checkedTerminals.Add(new PlacementCheckedTerminal(
                    tid, null, Exists: false, HasHvacConnector: false, ConnectorConnected: false,
                    SystemCompatible: false, Reason: $"terminal {tid} not found in document"));
                continue;
            }

            PathDto? draftPath = null;
            if (!hasIntent)
                draftBranchByTerminal.TryGetValue(tid, out draftPath);

            var connector = draftPath != null
                ? fi.MEPModel?.ConnectorManager?.Lookup(draftPath.ConnectorId)
                : Draft.TerminalConnector(fi);

            if (connector == null) {
                checkedTerminals.Add(new PlacementCheckedTerminal(
                    tid, fi.UniqueId, Exists: true, HasHvacConnector: false, ConnectorConnected: false,
                    SystemCompatible: false, Reason: $"terminal {tid} has no HVAC connector"));
                continue;
            }

            var isConnected = connector.IsConnected;
            var expectConnect = draftPath != null
                ? draftPath.Connect && !draftPath.Occupied
                : intentConnect && !isConnected;
            var compatible = system == null || !expectConnect || Draft.IsSystemCompatible(system.SystemClassification, connector.DuctSystemType);
            string? terminalReason = null;
            if (request.Action == PlacementBuildAction.Convert && draftPath != null && draftPath.Connect && !draftPath.Occupied && isConnected)
                terminalReason = $"terminal {tid} connector became connected after solve";
            else if (!compatible)
                terminalReason = $"terminal {tid} has incompatible duct system classification ({connector.DuctSystemType} vs {system!.Name})";

            checkedTerminals.Add(new PlacementCheckedTerminal(
                tid, fi.UniqueId, Exists: true, HasHvacConnector: true, ConnectorConnected: isConnected,
                SystemCompatible: compatible, Reason: terminalReason));
        }

        IReadOnlyList<long> actualTargetTerminals = intent != null
            ? intent.Terminals
            : draftBranchByTerminal.Keys.ToList();
        var targetSourceLabel = hasIntent ? "intent" : "draft";

        var recheck = PlacementBuildRules.EvaluateTargetRecheck(
            actualDocumentKey: docKey,
            expectedDocumentKey: request.ExpectedDocumentKey,
            levelResolved: level != null,
            systemResolved: system != null,
            checkedTerminals: checkedTerminals,
            requireSystem: requireSystem,
            requireSystemCompatibility: request.Action != PlacementBuildAction.Keep,
            requireUnconnectedTerminals: false,
            expectedTerminalIds: request.ExpectedTerminalIds,
            actualTargetTerminalIds: actualTargetTerminals,
            targetSourceLabel: targetSourceLabel);

        return (recheck, PlacementDraftRules.Pin(request, SafeIdentity(doc), SafeConvertedFrom(doc)));
    }

    private static List<long> CollectTargetTerminalIds(
        Document doc,
        PlacementBuildPlan plan,
        out Dictionary<long, PathDto> draftBranchByTerminal
    ) {
        var request = plan.Request;
        draftBranchByTerminal = new Dictionary<long, PathDto>();
        var ordered = new List<long>();
        var seen = new HashSet<long>();
        void Add(long id) {
            if (id != 0 && seen.Add(id)) ordered.Add(id);
        }

        if (request.ExpectedTerminalIds != null) {
            foreach (var id in request.ExpectedTerminalIds) Add(id);
        }

        if (plan.Intent is { } intent) {
            foreach (var id in intent.Terminals) Add(id);
        } else if (SafeReadDraft(doc) is { } draft) {
            foreach (var path in draft.Paths) {
                if (path.Kind == "branch" && path.TerminalId != 0) {
                    draftBranchByTerminal[path.TerminalId] = path;
                    Add(path.TerminalId);
                }
            }
        }

        return ordered;
    }

    private static SolveDto? SafeReadDraft(Document doc) {
        try { return DraftIdentity.Read(doc); }
        catch (PlacementRefusedException) { return null; }
    }

    private static PlacementDraftIdentity? SafeIdentity(Document doc) {
        try { return DraftIdentity.Identity(doc); }
        catch (PlacementRefusedException) { return null; }
    }

    private static string? SafeConvertedFrom(Document doc) {
        try { return DraftIdentity.ConvertedFrom(doc); }
        catch (PlacementRefusedException) { return null; }
    }

    private static string? FormatGeneration(SolveDto? solve) =>
        solve is { Generation: var g } && g != Guid.Empty ? g.ToString("D") : null;

    private static (IReadOnlyList<long> Ids, IReadOnlyList<string> UniqueIds) ExtractElementIdentities(
        IEnumerable<Element> elements
    ) {
        var sorted = elements
            .Where(e => e != null)
            .OrderBy(e => e.UniqueId, StringComparer.Ordinal)
            .ToArray();
        return (sorted.Select(e => e.Id.Value()).ToArray(), sorted.Select(e => e.UniqueId).ToArray());
    }
}
