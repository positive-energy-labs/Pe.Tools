namespace Pe.Revit.Global;

public readonly struct Result<TValue> {
    private readonly TValue? _value;
    private readonly Exception? _error;

    private Result(TValue? value, Exception? error) {
        this._value = value;
        this._error = error;
    }

    public void Deconstruct(out TValue? value, out Exception? error) {
        value = this._value;
        error = this._error;
    }

    public (TValue? value, Exception? error) AsTuple() => (this._value, this._error);

    public static implicit operator Result<TValue>(TValue value) =>
        new(value, null);

    public static implicit operator Result<TValue>(Exception error) =>
        new(default, error);
}
