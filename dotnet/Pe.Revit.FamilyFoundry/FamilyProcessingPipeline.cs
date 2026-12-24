using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.ProjDocument;
using System.Diagnostics;

namespace Pe.Revit.FamilyFoundry;

public readonly struct FamilyProcessingPipeline {
    internal FamilyProcessingPipeline(
        FamilyDocument famDoc,
        Document? projectDoc,
        Family? sourceFamily,
        FamilyProcessingContext context) {
        this.FamDoc = famDoc;
        this.ProjectDoc = projectDoc;
        this.SourceFamily = sourceFamily;
        this.Context = context;
    }

    public FamilyDocument FamDoc { get; }

    public Document? ProjectDoc { get; }

    public Family? SourceFamily { get; }

    public FamilyProcessingContext Context { get; }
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

        if (pipeline.SourceFamily is { } family)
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

    public static FamilyProcessingPipeline SaveToPaths(
        this FamilyProcessingPipeline pipeline,
        Func<FamilyDocument, List<string>> getSavePaths
    ) {
        _ = pipeline.FamDoc.SaveToPaths(getSavePaths);
        return pipeline;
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
