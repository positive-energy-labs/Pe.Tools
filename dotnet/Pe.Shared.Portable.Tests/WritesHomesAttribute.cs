using NUnit.Framework.Interfaces;
using Pe.Shared.Product;

/// <summary>
///     A test that writes a declared home names it here, as an operation does in <c>[Op(Writes = ...)]</c>.
///     Without it the write door refuses, because no operation is running.
/// </summary>
[AttributeUsage(AttributeTargets.Class | AttributeTargets.Method)]
public sealed class WritesHomesAttribute(params string[] homes) : Attribute, ITestAction {
    private readonly AsyncLocal<IDisposable?> _running = new();

    public ActionTargets Targets => ActionTargets.Test;

    public void BeforeTest(ITest test) => this._running.Value = HomeDoor.Enter(test.FullName, homes);

    public void AfterTest(ITest test) => this._running.Value?.Dispose();
}
