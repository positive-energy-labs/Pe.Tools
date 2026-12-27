using Pe.Shared.StorageRuntime.FamilyFoundry;
using Pe.Revit.Extensions.FamDocument;
using System.Diagnostics;

namespace Pe.Revit.FamilyFoundry;

public class AbortOperationException(string message) : Exception(Clean(message)) {
    private static readonly string DefaultMessage = "Aborted: no more work to do.";

    private static string Clean(string message) =>
        string.IsNullOrWhiteSpace(message) ? DefaultMessage : message;

    internal OperationLog ToOperationLog(string operationName) =>
        new(operationName, [new LogEntry("Aborted").Skip(this.Message)]);
}

public interface IExecutable {
    Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> ToFunc(OperationContext groupContext);
}

public interface IOperation : IExecutable {
    string Name { get; set; }
    string Description { get; }
    IOperationSettings Settings { get; }
    OperationLog Execute(FamilyDocument doc, FamilyProcessingContext processingContext, OperationContext groupContext);
}

public abstract class DocOperation<TSettings>(TSettings settings) : IOperation
    where TSettings : IOperationSettings {
    private string? _nameOverride;

    public TSettings Settings { get; set; } = settings;
    public abstract string Description { get; }

    public string Name {
        get => this._nameOverride ?? this.GetType().Name;
        set => this._nameOverride = value;
    }

    IOperationSettings IOperation.Settings => this.Settings;

    public Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> ToFunc(OperationContext groupContext) =>
        (famDoc, processingContext) => {
            try {
                var sw = Stopwatch.StartNew();
                var log = this.Execute(famDoc, processingContext, groupContext);
                log ??= new OperationLog("No Logs", []);
                sw.Stop();
                log.MsElapsed = sw.Elapsed.TotalMilliseconds;
                return [log];
            } catch (Exception ex) {
                return [
                    new OperationLog(
                        $"{this.Name}: (FATAL ERROR)",
                        [new LogEntry(ex.GetType().Name).Error(ex)])
                ];
            }
        };

    public abstract OperationLog Execute(
        FamilyDocument doc,
        FamilyProcessingContext processingContext,
        OperationContext groupContext
    );
}

public abstract class TypeOperation<TSettings>(TSettings settings) : IOperation
    where TSettings : IOperationSettings {
    private string? _nameOverride;

    public TSettings Settings { get; set; } = settings;
    public abstract string Description { get; }

    public string Name {
        get => this._nameOverride ?? this.GetType().Name;
        set => this._nameOverride = value;
    }

    IOperationSettings IOperation.Settings => this.Settings;

    public Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> ToFunc(OperationContext groupContext) =>
        (famDoc, processingContext) => {
            try {
                var fm = famDoc.FamilyManager;
                var typeLogs = new List<OperationLog>();
                var famTypes = fm.Types.Cast<FamilyType>()
                    .OrderBy(t => t == fm.CurrentType ? 0 : 1)
                    .ThenBy(t => t.Name)
                    .ToList();

                try {
                    foreach (var famType in famTypes) {
                        var swType = Stopwatch.StartNew();
                        fm.CurrentType = famType;
                        var typeLog = this.Execute(famDoc, processingContext, groupContext);
                        swType.Stop();

                        typeLog.MsElapsed = swType.Elapsed.TotalMilliseconds;
                        foreach (var entry in typeLog.Entries) entry.SetFamilyType(famDoc.Document.TypeName(famType));
                        typeLogs.Add(typeLog);
                    }

                    return [
                        new OperationLog(
                            this.Name,
                            typeLogs.SelectMany(log => log.Entries).ToList()
                        ) { MsElapsed = typeLogs.Sum(log => log.MsElapsed) }
                    ];
                } catch (AbortOperationException abort) {
                    return [abort.ToOperationLog(this.Name)];
                }
            } catch (Exception ex) {
                return [new OperationLog(this.Name, [new LogEntry(ex.GetType().Name).Error(ex)])];
            }
        };

    public abstract OperationLog Execute(
        FamilyDocument doc,
        FamilyProcessingContext processingContext,
        OperationContext groupContext
    );

    public void AbortOperation(string message) => throw new AbortOperationException(message);
}

public class MergedTypeOperation(List<(IOperation Op, OperationContext? Ctx)> operations) : IExecutable {
    private readonly HashSet<IOperation> _abortedOps = [];

    public List<(IOperation Op, OperationContext? Ctx)> Operations { get; } = operations;

    public Func<FamilyDocument, FamilyProcessingContext, List<OperationLog>> ToFunc(OperationContext? ignoredContext) =>
        (famDoc, processingContext) => {
            string? currFamTypeName = null;
            string? currOpName = null;
            try {
                var fm = famDoc.FamilyManager;
                var operationLogs = new List<OperationLog>();

                var famTypes = fm.Types.Cast<FamilyType>()
                    .OrderBy(t => t == fm.CurrentType ? 0 : 1)
                    .ThenBy(t => t.Name)
                    .ToList();

                foreach (var famType in famTypes) {
                    if (this._abortedOps.Count == this.Operations.Count)
                        break;

                    currFamTypeName = famDoc.Document.TypeName(famType);
                    var typeSwitchSw = Stopwatch.StartNew();
                    fm.CurrentType = famType;
                    typeSwitchSw.Stop();
                    var activeOpsCount = this.Operations.Count - this._abortedOps.Count;
                    var amortizedSwitchMs = activeOpsCount > 0
                        ? typeSwitchSw.Elapsed.TotalMilliseconds / activeOpsCount
                        : 0;

                    foreach (var (op, ctx) in this.Operations) {
                        if (this._abortedOps.Contains(op)) continue;

                        try {
                            currOpName = op.Name;
                            var opSw = Stopwatch.StartNew();
                            var log = op.Execute(famDoc, processingContext, ctx ?? new OperationContext());

                            opSw.Stop();

                            log.MsElapsed = opSw.Elapsed.TotalMilliseconds + amortizedSwitchMs;
                            foreach (var entry in log.Entries) entry.SetFamilyType(currFamTypeName);
                            operationLogs.Add(log);
                        } catch (AbortOperationException abort) {
                            _ = this._abortedOps.Add(op);
                            operationLogs.Add(abort.ToOperationLog(op.Name));
                        }
                    }
                }

                return operationLogs
                    .GroupBy(log => log.OperationName)
                    .Select(group => new OperationLog(group.Key, group.SelectMany(log => log.Entries).ToList()) {
                        MsElapsed = group.Sum(log => log.MsElapsed)
                    })
                    .ToList();
            } catch (Exception ex) {
                var errorLog = new LogEntry(currFamTypeName ?? "Unknown Family Type").Error(ex);
                return [
                    new OperationLog(
                        $"Operation {currOpName ?? "Unknown Operation"} (FATAL ERROR)",
                        [errorLog])
                ];
            }
        };
}

public class DefaultOperationSettings : IOperationSettings {
    public bool Enabled { get; init; } = true;
}

public class OperationGroup<TSettings> where TSettings : IOperationSettings {
    protected OperationGroup(
        string description,
        List<IOperation> operations,
        IEnumerable<string> groupContextKeys
    ) {
        this.Description = description;
        this.Operations = operations;
        this.GroupContext = new OperationContext();

        foreach (var key in groupContextKeys) this.GroupContext.InitializeEntry(key);
    }

    public string Name => this.GetType().Name;

    public OperationContext GroupContext { get; }

    public string Description { get; init; }
    public List<IOperation> Operations { get; init; }
}
