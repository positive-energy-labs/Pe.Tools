using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Tasks;
using System.Diagnostics;

namespace Pe.Revit.FamilyFoundry;

public readonly struct FamilyProcessingPipeline {
    internal FamilyProcessingPipeline(
        FamilyDocument famDoc,
        Document? projectDoc,
        Family? sourceFamily,
        Family? loadedFamily,
        FamilyProcessingContext context) {
        this.FamDoc = famDoc;
        this.ProjectDoc = projectDoc;
        this.SourceFamily = sourceFamily;
        this.LoadedFamily = loadedFamily;
        this.Context = context;
    }

    public FamilyDocument FamDoc { get; }

    public Document? ProjectDoc { get; }

    public Family? SourceFamily { get; }

    public Family? LoadedFamily { get; }

    public FamilyProcessingContext Context { get; }


    public bool IsLoaded => this.LoadedFamily != null;
}

public static class FamilyProcessingPipelineExtensions {
    public static FamilyDocument StartPipeline(
        this FamilyDocument famDoc,
        Document projectDoc,
        Family sourceFamily,
        Action<FamilyProcessingPipeline> configure,
        out FamilyProcessingContext context
    ) {
        if (projectDoc == null) throw new ArgumentNullException(nameof(projectDoc));
        if (configure == null) throw new ArgumentNullException(nameof(configure));

        context = new FamilyProcessingContext { FamilyName = famDoc.Document.GetFamilyDisplayName() };

        var sw = Stopwatch.StartNew();

        try {
            var pipeline = new FamilyProcessingPipeline(
                famDoc,
                projectDoc,
                sourceFamily,
                null,
                context);

            configure(pipeline);
        } catch (Exception ex) {
            context.OperationLogs = new Exception(
                $"Failed to process family {context.FamilyName}: {ex.ToStringDemystified()}");
        } finally {
            sw.Stop();
            context.TotalMs = sw.Elapsed.TotalMilliseconds;
        }

        return famDoc;
    }

    public static FamilyDocument StartPipeline(
        this FamilyDocument famDoc,
        Action<FamilyProcessingPipeline> configure,
        out FamilyProcessingContext context
    ) {
        if (configure == null) throw new ArgumentNullException(nameof(configure));

        context = new FamilyProcessingContext { FamilyName = famDoc.Document.GetFamilyDisplayName() };

        var sw = Stopwatch.StartNew();

        try {
            var pipeline = new FamilyProcessingPipeline(
                famDoc,
                null,
                null,
                null,
                context);

            configure(pipeline);
        } catch (Exception ex) {
            context.OperationLogs = new Exception(
                $"Failed to process family {context.FamilyName}: {ex.ToStringDemystified()}");
        } finally {
            sw.Stop();
            context.TotalMs = sw.Elapsed.TotalMilliseconds;
        }

        return famDoc;
    }

    public static FamilyProcessingPipeline TapProject(
        this FamilyProcessingPipeline pipeline,
        Action<Document, Family> action
    ) {
        if (pipeline.ProjectDoc == null) return pipeline;

        var family = pipeline.IsLoaded ? pipeline.LoadedFamily : pipeline.SourceFamily;
        if (family != null)
            action(pipeline.ProjectDoc, family);

        return pipeline;
    }

    public static FamilyProcessingPipeline TapFamilyDoc(
        this FamilyProcessingPipeline pipeline,
        Action<FamilyDocument> action
    ) {
        action(pipeline.FamDoc);
        return pipeline;
    }

    public static FamilyProcessingPipeline Process<TContext>(
        this FamilyProcessingPipeline pipeline,
        Func<FamilyDocument, TContext, List<OperationLog>>[] callbacks,
        IReadOnlyList<string>? transactionNames = null,
        bool suppressWarnings = false
    ) {
        if (pipeline.Context == null)
            throw new InvalidOperationException("Context must be set before calling Process()");

        var sw = Stopwatch.StartNew();
        var commitLogs = new List<OperationLog>();
        _ = pipeline.FamDoc.Process((TContext)(object)pipeline.Context, callbacks,
            out var results,
            transactionNames,
            (transactionName, diagnostics) => {
                if (diagnostics.Count == 0)
                    return;

                var entries = diagnostics
                    .Select((diagnostic, index) => diagnostic.IsError
                        ? new LogEntry($"Commit diagnostic {index + 1}").Error(diagnostic.Message)
                        : new LogEntry($"Commit diagnostic {index + 1}").Skip(diagnostic.Message))
                    .ToList();
                commitLogs.Add(new OperationLog($"{transactionName}: Commit", entries));
            },
            suppressWarnings);
        sw.Stop();

        pipeline.Context.OperationLogs = results.Concat(commitLogs).ToList();
        pipeline.Context.OperationsMs = sw.Elapsed.TotalMilliseconds;

        return pipeline;
    }

    public static FamilyProcessingPipeline SaveToPaths(
        this FamilyProcessingPipeline pipeline,
        Func<FamilyDocument, List<string>> getSavePaths
    ) {
        _ = pipeline.FamDoc.SaveToPaths(getSavePaths);
        return pipeline;
    }

    public static FamilyProcessingPipeline Load(
        this FamilyProcessingPipeline pipeline,
        IFamilyLoadOptions? options = null
    ) {
        if (pipeline.ProjectDoc == null)
            throw new InvalidOperationException("Cannot call Load() in family-doc-only mode.");

        if (pipeline.IsLoaded)
            throw new InvalidOperationException("Load() has already been called on this pipeline.");

        var diagnostics = new List<(bool IsError, string Message)>();
        var loadedFamily = PeToolsFailureHandling.ExecuteWithFailureHandling(
            pipeline.ProjectDoc,
            () => pipeline.FamDoc.LoadFamily(pipeline.ProjectDoc, options ?? new DefaultFamilyLoadOptions()),
            diagnostics,
            pipeline.FamDoc.Document);
        if (diagnostics.Count > 0)
            AppendLoadDiagnostics(pipeline.Context, diagnostics);

        return new FamilyProcessingPipeline(
            pipeline.FamDoc,
            pipeline.ProjectDoc,
            pipeline.SourceFamily,
            loadedFamily,
            pipeline.Context);
    }

    private static void AppendLoadDiagnostics(
        FamilyProcessingContext context,
        IReadOnlyList<(bool IsError, string Message)> diagnostics
    ) {
        var entries = diagnostics
            .Select((diagnostic, index) => diagnostic.IsError
                ? new LogEntry($"Commit diagnostic {index + 1}").Error(diagnostic.Message)
                : new LogEntry($"Commit diagnostic {index + 1}").Skip(diagnostic.Message))
            .ToList();
        var loadLog = new OperationLog("LoadFamily: Commit", entries);
        var (operationLogs, operationLogsError) = context.OperationLogs;
        context.OperationLogs = operationLogsError is null && operationLogs is not null
            ? operationLogs.Concat([loadLog]).ToList()
            : new List<OperationLog> { loadLog };
    }

    public static FamilyProcessingPipeline CollectPreSnapshot(
        this FamilyProcessingPipeline pipeline,
        SnapshotCapturePipeline? collectorQueue
    ) {
        if (pipeline.Context == null)
            throw new InvalidOperationException("Context must be set before calling CollectPreSnapshot()");

        if (collectorQueue == null)
            return pipeline;

        if (pipeline.Context.PreProcessSnapshot != null)
            throw new InvalidOperationException("Pre-snapshot has already been collected for this context");

        var sw = Stopwatch.StartNew();
        var result = pipeline.CollectSnapshot(collectorQueue, (ctx, s) => ctx.PreProcessSnapshot = s);
        sw.Stop();
        pipeline.Context.PreCollectionMs = sw.Elapsed.TotalMilliseconds;

        return result;
    }

    public static FamilyProcessingPipeline CollectPostSnapshot(
        this FamilyProcessingPipeline pipeline,
        SnapshotCapturePipeline? collectorQueue
    ) {
        if (pipeline.Context == null)
            throw new InvalidOperationException("Context must be set before calling CollectPostSnapshot()");

        if (collectorQueue == null)
            return pipeline;

        if (pipeline.Context.PostProcessSnapshot != null)
            throw new InvalidOperationException("Post-snapshot has already been collected for this context");

        var sw = Stopwatch.StartNew();
        var result = pipeline.CollectSnapshot(collectorQueue, (ctx, s) => ctx.PostProcessSnapshot = s);
        sw.Stop();
        pipeline.Context.PostCollectionMs = sw.Elapsed.TotalMilliseconds;

        return result;
    }

    private static FamilyProcessingPipeline CollectSnapshot(
        this FamilyProcessingPipeline pipeline,
        SnapshotCapturePipeline collectorQueue,
        Action<FamilyProcessingContext, FamilySnapshot> setSnapshot
    ) {
        var snapshot = new FamilySnapshot { FamilyName = pipeline.Context.FamilyName };
        setSnapshot(pipeline.Context, snapshot);

        var projectCollector = collectorQueue.ToProjectCollectorFunc();
        var famDocCollector = collectorQueue.ToFamilyDocCollectorFunc();

        return pipeline
            .TapProject((doc, fam) => projectCollector(snapshot, doc, fam))
            .TapFamilyDoc(famDoc => famDocCollector(snapshot, famDoc));
    }
}
