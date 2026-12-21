using Pe.Shared.StorageRuntime.FamilyFoundry;
using Pe.Revit.Extensions.FamDocument;

namespace Pe.Revit.FamilyFoundry;

public class OperationQueue {
    private readonly List<(IOperation Op, OperationContext? Ctx)> _operations = new();

    public IReadOnlyList<IOperation> Operations => this._operations.Select(o => o.Op).ToList();

    public OperationQueue Add(
        IOperation operation
    ) {
        if (operation.Settings?.Enabled == false) return this;
        this._operations.Add((operation, null));
        return this;
    }

    public OperationQueue Add<TSettings>(
        OperationGroup<TSettings> group
    ) where TSettings : IOperationSettings {
        foreach (var operation in group.Operations) {
            operation.Name = $"{group.Name}: {operation.Name}";
            if (operation.Settings?.Enabled == false) continue;
            this._operations.Add((operation, group.GroupContext));
        }

        return this;
    }

    public void ResetAllGroupContexts() {
        foreach (var operation in this.Operations.OfType<Reconcile.ReconcileFamily>()) operation.Reset();
        this._operations
            .Select(o => o.Ctx)
            .Where(c => c != null)
            .Cast<OperationContext>()
            .Distinct()
            .ToList()
            .ForEach(c => c.Reset());
    }

    public List<(string Name, string Description, string Type, string IsMerged)> GetExecutableMetadata() {
        var ops = this.ToTypeOptimizedExecutableList();
        var result = new List<(string Name, string Description, string Type, string IsMerged)>();
        foreach (var (executable, _) in ops) {
            switch (executable) {
            case MergedTypeOperation mergedOp:
                result.AddRange(mergedOp.Operations.Select(o =>
                    (o.Op.Name, o.Op.Description, GetOperationType(o.Op), "Merged")));
                break;
            case IOperation operation:
                result.Add((operation.Name, operation.Description, GetOperationType(operation), "Single"));
                break;
            default:
                throw new InvalidOperationException($"Unknown operation type: {executable.GetType().Name}");
            }
        }

        return result;
    }

    public string GetExecutableMetadataString() {
        var op = this.GetExecutableMetadata();
        var result = "";
        foreach (var o in op) result += $"[Batch {o.IsMerged}] {o.Type}: {o.Name} - {o.Description}\n";
        return result;
    }

    private static string GetOperationType(IOperation op) {
        var opType = op.GetType();
        while (opType != null) {
            if (opType.IsGenericType) {
                var genericDef = opType.GetGenericTypeDefinition();
                if (genericDef.Name.StartsWith("DocOperation")) return "Doc";
                if (genericDef.Name.StartsWith("TypeOperation")) return "Type";
            }

            opType = opType.BaseType;
        }

        throw new InvalidOperationException(
            $"Operation {op.GetType().Name} does not inherit from DocOperation<T> or TypeOperation<T>");
    }


    public Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>>[] ToFuncs(
        bool optimizeTypeOperations = true,
        bool singleTransaction = true
    ) {
        var named = this.ToNamedFuncs(optimizeTypeOperations, singleTransaction);
        return named.Select(item => item.Callback).ToArray();
    }

    public (string Name, Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> Callback)[] ToNamedFuncs(
        bool optimizeTypeOperations = true,
        bool singleTransaction = true
    ) {
        var executableOps = optimizeTypeOperations
            ? this.ToTypeOptimizedExecutableList()
            : this.ToExecutableList();
        var namedFuncs = executableOps
            .Select(pair => (
                Name: GetExecutableName(pair.Executable),
                Callback: pair.Executable.ToFunc(pair.Ctx ?? new OperationContext())))
            .ToArray();

        for (var index = 0; index < executableOps.Count; index++) {
            var contexts = Contexts(executableOps[index]).Where(ctx =>
                !executableOps.Skip(index + 1).SelectMany(Contexts).Contains(ctx)).Distinct().ToList();
            if (contexts.Count == 0) continue;
            var callback = namedFuncs[index].Callback;
            namedFuncs[index].Callback = (doc, context) => {
                var logs = callback(doc, context);
                logs.AddRange(contexts.Select(ctx => ctx.Complete()));
                return logs;
            };
        }

        return singleTransaction
            ? this.BundleFuncs(namedFuncs)
            : namedFuncs;
    }

    private static IEnumerable<OperationContext> Contexts((IExecutable Executable, OperationContext? Ctx) pair) =>
        pair.Executable is MergedTypeOperation merged
            ? merged.Operations.Select(p => p.Ctx).OfType<OperationContext>()
            : pair.Ctx is { } context ? [context] : [];

    private List<(IExecutable Executable, OperationContext? Ctx)> ToExecutableList() =>
        this._operations.Select(o => ((IExecutable)o.Op, o.Ctx)).ToList();

    public List<(IExecutable Executable, OperationContext? Ctx)> ToTypeOptimizedExecutableList() {
        var finalOps = new List<(IExecutable, OperationContext?)>();
        var currentBatch = new List<(IOperation Op, OperationContext? Ctx)>();

        foreach (var (op, ctx) in this._operations) {
            var isTypeOp = IsTypeOperation(op);

            if (isTypeOp)
                currentBatch.Add((op, ctx));
            else {
                if (currentBatch.Count > 0) {
                    finalOps.Add((new MergedTypeOperation(currentBatch), null));
                    currentBatch = [];
                }

                finalOps.Add((op, ctx));
            }
        }

        if (currentBatch.Count > 0)
            finalOps.Add((new MergedTypeOperation(currentBatch), null));

        return finalOps;
    }

    private static bool IsTypeOperation(IOperation op) {
        var opType = op.GetType();
        while (opType != null) {
            if (opType.IsGenericType) {
                var genericDef = opType.GetGenericTypeDefinition();
                if (genericDef.Name.StartsWith("TypeOperation")) return true;
            }

            opType = opType.BaseType;
        }

        return false;
    }

    private static string GetExecutableName(IExecutable executable) =>
        executable switch {
            MergedTypeOperation merged => string.Join(" + ", merged.Operations.Select(operation => operation.Op.Name)),
            IOperation operation => operation.Name,
            _ => executable.GetType().Name
        };

    private (string Name, Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> Callback)[] BundleFuncs(
        (string Name, Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> Callback)[] actions
    ) {
        if (actions.Length == 0) return actions;

        List<OperationLog> BundleActions(FamilyDocument famDoc, FamilyProcessingContext context) {
            var allLogs = new List<OperationLog>();
            foreach (var action in actions) allLogs.AddRange(action.Callback(famDoc, context));
            return allLogs;
        }

        return [(string.Join(" + ", actions.Select(action => action.Name)), BundleActions)];
    }
}
