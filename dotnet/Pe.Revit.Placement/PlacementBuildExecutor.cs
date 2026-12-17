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
///     <c>placement.build</c> bridge op. Enforces pre-mutation live target recheck, Settled Decision #1 rollback/keep
///     semantics, FE #3 lookalike preservation (never touches unstamped placeholders), and FE #4 terminal loop refusal.
/// </summary>
internal static class PlacementBuildExecutor {
    internal static PlacementBuildOutcome? Preflight(Document doc, PlacementBuildRequest request) {
        var docKey = PeDocumentIdentity.KeyOf(doc).Value;
        var level = TK.TryResolveLevel(doc, request.Level);

        if (doc.IsReadOnly) {
            var readOnlyRecheck = PlacementBuildRules.EvaluateTargetRecheck(
                docKey,
                request.ExpectedDocumentKey,
                levelResolved: level != null,
                systemResolved: false,
                Array.Empty<PlacementCheckedTerminal>(),
                requireSystem: false,
                requireSystemCompatibility: false);
            return PlacementBuildRules.RefusedOutcome(
                request.Action,
                request.Mode,
                docKey,
                FormatGeneration(SafeReadDraft(doc)),
                readOnlyRecheck,
                PlacementFailureKind.ReadOnlyDocument,
                "The document is read-only. Open a writable document to execute placement builds.",
                blocker: null,
                draftRetained: DraftIdentity.HasPlaceholderDraft(doc),
                residueCount: 0,
                report: "REFUSED: document is read-only.");
        }

        if (PlacementBuildRules.ValidateRequestShape(request) is { } shapeError)
            return ShapeRefusal(doc, docKey, request, level != null, shapeError);

        var (recheck, activeDraft, generationMismatch) = RecheckTargets(doc, docKey, request, level);

        if (!recheck.Passed) {
            return PlacementBuildRules.RefusedOutcome(
                request.Action,
                request.Mode,
                docKey,
                FormatGeneration(activeDraft),
                recheck,
                PlacementFailureKind.TargetInvalid,
                recheck.Reason ?? "Live target recheck failed.",
                blocker: null,
                draftRetained: DraftIdentity.HasPlaceholderDraft(doc),
                residueCount: 0,
                report: recheck.Reason ?? "Live target recheck failed.");
        }

        if (generationMismatch is not null) {
            return PlacementBuildRules.RefusedOutcome(
                request.Action,
                request.Mode,
                docKey,
                FormatGeneration(activeDraft),
                recheck,
                PlacementFailureKind.StaleDraft,
                generationMismatch,
                blocker: null,
                draftRetained: DraftIdentity.HasPlaceholderDraft(doc),
                residueCount: 0,
                report: generationMismatch);
        }

        return null;
    }

    internal static PlacementResidueSnapshot CaptureResidueSnapshot(Document doc, PlacementBuildRequest request) {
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
        foreach (var tid in CollectTargetTerminalIds(doc, request, out _)) {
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
        PlacementBuildRequest request
    ) {
        if (request is null) throw new ArgumentNullException(nameof(request));
        var docKey = PeDocumentIdentity.KeyOf(doc).Value;

        if (doc.IsReadOnly) {
            var readOnlyRecheck = PlacementBuildRules.EvaluateTargetRecheck(
                docKey, request.ExpectedDocumentKey, levelResolved: true, systemResolved: false,
                Array.Empty<PlacementCheckedTerminal>(), requireSystem: false, requireSystemCompatibility: false);
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, FormatGeneration(SafeReadDraft(doc)), readOnlyRecheck,
                PlacementFailureKind.ReadOnlyDocument,
                "The document is read-only. Open a writable document to execute placement builds.",
                blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0,
                report: "REFUSED: document is read-only.");
        }

        if (PlacementBuildRules.ValidateRequestShape(request) is { } shapeError)
            return ShapeRefusal(doc, docKey, request, levelResolved: true, shapeError);

        var (recheck, activeDraft, generationMismatch) = RecheckTargets(doc, docKey, request, level);
        if (!recheck.Passed) {
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, FormatGeneration(activeDraft), recheck,
                PlacementFailureKind.TargetInvalid, recheck.Reason ?? "Live target recheck failed.",
                blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0,
                report: recheck.Reason ?? "Live target recheck failed.");
        }

        if (generationMismatch is not null) {
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, FormatGeneration(activeDraft), recheck,
                PlacementFailureKind.StaleDraft, generationMismatch,
                blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0,
                report: generationMismatch);
        }

        var snapshot = CaptureResidueSnapshot(doc, request);
        try {
            return request.Action switch {
                PlacementBuildAction.Solve => ExecuteSolve(placer, doc, docKey, request, recheck),
                PlacementBuildAction.Convert => ExecuteConvert(placer, doc, level, docKey, request, recheck),
                PlacementBuildAction.Keep => ExecuteKeep(placer, doc, docKey, request, activeDraft, recheck),
                _ => PlacementBuildRules.RefusedOutcome(
                    request.Action, request.Mode, docKey, FormatGeneration(activeDraft), recheck,
                    PlacementFailureKind.TargetInvalid, $"Unsupported placement build action '{request.Action}'.",
                    blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0,
                    report: $"Unsupported placement build action '{request.Action}'.")
            };
        } catch (PlacementRefusedException ex) {
            var (draftRetained, residueCount, liveGeneration) = MeasurePostRollback(doc, snapshot);
            var kind = ex.FailureKind != PlacementFailureKind.None
                ? ex.FailureKind
                : PlacementBuildRules.ClassifyFailure(ex.Message, ex.Blocker);
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, liveGeneration, recheck,
                kind, ex.Message, ex.Blocker, draftRetained, residueCount, ex.Message);
        } catch (Exception ex) {
            var (draftRetained, residueCount, liveGeneration) = MeasurePostRollback(doc, snapshot);
            var kind = PlacementBuildRules.ClassifyFailure(ex.Message);
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, liveGeneration, recheck,
                kind, ex.Message, blocker: null, draftRetained, residueCount, ex.Message);
        }
    }

    private static PlacementBuildOutcome ShapeRefusal(
        Document doc,
        string docKey,
        PlacementBuildRequest request,
        bool levelResolved,
        string shapeError
    ) {
        var shapeRecheck = new PlacementTargetRecheck(
            Passed: false,
            DocumentKey: docKey,
            DocumentMatched: string.IsNullOrWhiteSpace(request.ExpectedDocumentKey)
                             || string.Equals(docKey, request.ExpectedDocumentKey!.Trim(), StringComparison.Ordinal),
            LevelResolved: levelResolved,
            SystemResolved: false,
            CheckedTerminals: Array.Empty<PlacementCheckedTerminal>(),
            Reason: shapeError);
        return PlacementBuildRules.RefusedOutcome(
            request.Action, request.Mode, docKey, FormatGeneration(SafeReadDraft(doc)), shapeRecheck,
            PlacementFailureKind.TargetInvalid, shapeError, blocker: null,
            draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0, report: shapeError);
    }

    private static PlacementBuildOutcome ExecuteSolve(
        DuctPlacer placer,
        Document doc,
        string docKey,
        PlacementBuildRequest request,
        PlacementTargetRecheck recheck
    ) {
        if (string.IsNullOrWhiteSpace(request.IntentJson)) {
            return PlacementBuildRules.RefusedOutcome(
                PlacementBuildAction.Solve, request.Mode, docKey, FormatGeneration(SafeReadDraft(doc)), recheck,
                PlacementFailureKind.TargetInvalid, "Solve requires intentJson.",
                blocker: null, draftRetained: DraftIdentity.HasPlaceholderDraft(doc), residueCount: 0,
                report: "Solve requires intentJson.");
        }

        var (solved, report) = placer.SolveDraft(request.IntentJson!);
        return PlacementBuildRules.DraftedOutcome(
            request.Mode,
            docKey,
            solved.Generation.ToString("D"),
            recheck,
            clearanceVerified: solved.Incomplete == null,
            report: report);
    }

    private static PlacementBuildOutcome ExecuteConvert(
        DuctPlacer placer,
        Document doc,
        Level level,
        string docKey,
        PlacementBuildRequest request,
        PlacementTargetRecheck recheck
    ) {
        if (request.Mode == PlacementBuildMode.Automatic) {
            // Settled Decision #1 (Automatic): success atomically converts + keeps; failure rolls back with zero residue.
            var (solved, keptElements, report) = DraftUnit.Run(doc, "Placement automatic build", () => {
                var sb = new StringBuilder();
                if (!string.IsNullOrWhiteSpace(request.IntentJson)) {
                    var lines = new List<string>();
                    Action<string> say = line => { sb.AppendLine(line); lines.Add(line); };
                    var intent = TK.ParseIntent(doc, request.IntentJson!, level);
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
                var (kept, keepReport) = placer.KeepConvertedDetailed();
                sb.AppendLine(keepReport);
                return (convertedSolve, kept, sb.ToString());
            });

            var (ids, uids) = ExtractElementIdentities(keptElements);
            return PlacementBuildRules.KeptOutcome(
                PlacementBuildAction.Convert,
                PlacementBuildMode.Automatic,
                docKey,
                solved.Generation.ToString("D"),
                recheck,
                ids,
                uids,
                jointsVerified: true,
                clearanceVerified: true,
                report: report);
        }

        // Settled Decision #1 (Manual): converts strictly the existing draft; success stays replaceable until Keep;
        // failure retains the exact editable draft with zero residue.
        var (solveDto, owned, commitReport) = DraftUnit.Run(doc, "Placement commit", placer.ConvertDraftDetailed);
        var (placedIds, placedUids) = ExtractElementIdentities(owned);
        return PlacementBuildRules.ConvertedOutcome(
            docKey,
            solveDto.Generation.ToString("D"),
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
        SolveDto? activeDraft,
        PlacementTargetRecheck recheck
    ) {
        var (kept, report) = DraftUnit.Run(doc, "Placement keep", placer.KeepConvertedDetailed);
        var (ids, uids) = ExtractElementIdentities(kept);
        return PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Keep,
            request.Mode,
            docKey,
            FormatGeneration(activeDraft),
            recheck,
            ids,
            uids,
            jointsVerified: true,
            clearanceVerified: true,
            report: report);
    }

    private static (PlacementTargetRecheck Recheck, SolveDto? ActiveDraft, string? GenerationMismatch) RecheckTargets(
        Document doc,
        string docKey,
        PlacementBuildRequest request,
        Level? level
    ) {
        var activeDraft = SafeReadDraft(doc);
        var hasIntent = !string.IsNullOrWhiteSpace(request.IntentJson);

        string? intentError = null;
        var intentSystemName = "Supply Air";
        var intentConnect = true;
        var intentTerminals = new List<long>();
        if (hasIntent && !TK.TryInspectIntentTargets(request.IntentJson!, out intentSystemName, out intentTerminals, out intentConnect, out intentError)) {
            var invalidIntent = new PlacementTargetRecheck(
                Passed: false,
                DocumentKey: docKey,
                DocumentMatched: string.IsNullOrWhiteSpace(request.ExpectedDocumentKey)
                                 || string.Equals(docKey, request.ExpectedDocumentKey!.Trim(), StringComparison.Ordinal),
                LevelResolved: level != null,
                SystemResolved: false,
                CheckedTerminals: Array.Empty<PlacementCheckedTerminal>(),
                Reason: $"Live target recheck failed: {intentError}");
            return (invalidIntent, activeDraft, null);
        }

        MechanicalSystemType? system = null;
        if (hasIntent)
            system = TK.TryResolveSystem(doc, intentSystemName);
        else if (activeDraft != null)
            system = doc.GetElement(activeDraft.SystemTypeId.ToElementId()) as MechanicalSystemType;

        var requireSystem = request.Action != PlacementBuildAction.Keep && (hasIntent || activeDraft != null);
        var terminalIds = CollectTargetTerminalIds(doc, request, out var draftBranchByTerminal);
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

        IReadOnlyList<long> actualTargetTerminals = hasIntent
            ? intentTerminals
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

        string? generationMismatch = null;
        if (!string.IsNullOrWhiteSpace(request.ExpectedGeneration) && !hasIntent) {
            var actualGen = FormatGeneration(activeDraft);
            if (actualGen == null || !string.Equals(actualGen, request.ExpectedGeneration!.Trim(), StringComparison.OrdinalIgnoreCase))
                generationMismatch = $"Draft generation mismatch: expected '{request.ExpectedGeneration!.Trim()}', found '{actualGen ?? "none"}'.";
        }

        return (recheck, activeDraft, generationMismatch);
    }

    private static List<long> CollectTargetTerminalIds(
        Document doc,
        PlacementBuildRequest request,
        out Dictionary<long, PathDto> draftBranchByTerminal
    ) {
        draftBranchByTerminal = new Dictionary<long, PathDto>();
        var ordered = new List<long>();
        var seen = new HashSet<long>();
        void Add(long id) {
            if (id != 0 && seen.Add(id)) ordered.Add(id);
        }

        if (request.ExpectedTerminalIds != null) {
            foreach (var id in request.ExpectedTerminalIds) Add(id);
        }

        if (!string.IsNullOrWhiteSpace(request.IntentJson)
            && TK.TryInspectIntentTargets(request.IntentJson!, out _, out var intentTerms, out _, out _)) {
            foreach (var id in intentTerms) Add(id);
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
