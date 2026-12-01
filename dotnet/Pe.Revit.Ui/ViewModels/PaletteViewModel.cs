using Pe.Revit.Ui.Core;
using Pe.Revit.Ui.Core.Services;
using System.Collections.ObjectModel;
using System.Windows.Threading;

namespace Pe.Revit.Ui.ViewModels;

/// <summary>
///     Non-generic interface for type-erased access in Palette component
/// </summary>
public interface IPaletteViewModel {
    IRelayCommand MoveSelectionUpCommand { get; }
    IRelayCommand MoveSelectionDownCommand { get; }

    /// <summary>Whether tabs are enabled for this palette (only true for multi-tab)</summary>
    bool HasTabs { get; }

    /// <summary>Number of visible tabs for UI (0 if single-tab)</summary>
    int TabCount { get; }

    /// <summary>Actual number of tab definitions (includes single-tab palettes)</summary>
    int ActualTabCount { get; }

    /// <summary>Currently selected tab index</summary>
    int SelectedTabIndex { get; set; }

    /// <summary>Whether the current tab has filtering enabled</summary>
    bool CurrentTabHasFiltering { get; }

    /// <summary>Event raised when selected tab changes</summary>
    event EventHandler SelectedTabChanged;
}

/// <summary>
///     Generic ViewModel for the SelectablePalette window with optional filtering support
/// </summary>
public partial class PaletteViewModel<TItem> : ObservableObject, IPaletteViewModel
    where TItem : class, IPaletteListItem {
    private const int SelectionDebounceMs = 300;
    private readonly DispatcherTimer _debounceTimer;
    private readonly Dispatcher _dispatcher;
    private readonly SearchFilterService<TItem> _searchService;
    private readonly DispatcherTimer _selectionDebounceTimer;
    private readonly SemaphoreSlim _snapshotGate = new(1, 1);

    public readonly IReadOnlyList<TabDefinition<TItem>>? Tabs;

    /// <summary> Snapshot of the current tab for safe background filtering </summary>
    private List<PaletteSearchSnapshot<TItem>> _currentSnapshot = [];

    private CancellationTokenSource? _filterCts;
    private int _filterSequence;

    /// <summary> Tracks whether this is the initial load (for higher priority rendering) </summary>
    private bool _isInitialLoad = true;

    /// <summary> Callback to run after initial items load (set via ViewModelMutator) </summary>
    private Action? _onInitialLoadComplete;

    /// <summary> Current search text </summary>
    [ObservableProperty] private string _searchText = string.Empty;

    [ObservableProperty] private string _statusText = string.Empty;

    private string _selectedFilterValue = string.Empty;

    /// <summary> Currently selected index in the filtered list </summary>
    [ObservableProperty] private int _selectedIndex = -1;

    /// <summary> Currently selected item </summary>
    [ObservableProperty] private TItem? _selectedItem;

    private int _selectedTabIndex;
    private int _snapshotTabIndex = -1;
    private int _snapshotRevision;

    public PaletteViewModel(
        SearchFilterService<TItem> searchService,
        IReadOnlyList<TabDefinition<TItem>> tabs,
        int defaultTabIndex = 0
    ) {
        this._dispatcher = Dispatcher.CurrentDispatcher;
        this._searchService = searchService;
        this.Tabs = tabs;
        var tabCount = tabs?.Count ?? 0;
        this._selectedTabIndex = tabCount > 1 ? BclCompat.Clamp(defaultTabIndex, 0, tabCount - 1) : 0;

        this._debounceTimer = new DispatcherTimer(DispatcherPriority.Render) {
            Interval = TimeSpan.FromMilliseconds(50)
        };
        this._debounceTimer.Tick += (_, _) => {
            this._debounceTimer.Stop();
            this.FilterItems();
        };

        // Initialize debounce timer for selection changes (configurable, default 300ms)
        this._selectionDebounceTimer =
            new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(SelectionDebounceMs) };
        this._selectionDebounceTimer.Tick += (_, _) => {
            this._selectionDebounceTimer.Stop();
            this.SelectionChangedDebounced?.Invoke(this, EventArgs.Empty);
        };

        this._searchService.LoadUsageData();

        this.FilteredItems = new ObservableCollection<TItem>();

        // Initialize AvailableFilterValues collection (will be populated per-tab or globally)
        var hasAnyFilterKeySelectors = this.Tabs?.Any(t => t.FilterKeySelector != null) == true;
        if (hasAnyFilterKeySelectors)
            this.AvailableFilterValues = new ObservableCollection<string>();

        // Populate initial filter values
        this.UpdateAvailableFilterValuesForCurrentTab();

        this.FilterItems();

        if (this.FilteredItems.Count > 0)
            this.SelectedIndex = 0;
    }

    /// <summary> Filtered list of items based on search text and optional filter </summary>
    public ObservableCollection<TItem> FilteredItems { get; }

    /// <summary> Available filter values (only populated if filtering is enabled) </summary>
    public ObservableCollection<string>? AvailableFilterValues { get; }

    /// <summary> Whether filtering is enabled for this palette </summary>
    public bool IsFilteringEnabled => this.CurrentTabHasFiltering;

    /// <summary> Currently selected filter value </summary>
    public string SelectedFilterValue {
        get => this._selectedFilterValue;
        set {
            if (this.SetProperty(ref this._selectedFilterValue, value))
                this.FilterItems();
        }
    }

    /// <summary> Whether the tab bar UI should be shown (only for multi-tab palettes) </summary>
    public bool HasTabs => this.Tabs is { Count: > 1 };

    /// <summary>
    ///     Number of visible tabs for UI purposes (0 if single-tab).
    ///     Use <see cref="ActualTabCount" /> for action binding iteration.
    /// </summary>
    public int TabCount => this.HasTabs ? this.Tabs?.Count ?? 0 : 0;

    /// <summary>
    ///     Actual number of tab definitions (includes single-tab palettes).
    ///     Used for action binding setup and item loading.
    /// </summary>
    public int ActualTabCount => this.Tabs?.Count ?? 0;

    /// <summary> Whether the current tab has filtering enabled </summary>
    public bool CurrentTabHasFiltering => this.GetActiveTab(this._selectedTabIndex)?.FilterKeySelector != null;

    /// <summary> Currently selected tab index </summary>
    public int SelectedTabIndex {
        get => this._selectedTabIndex;
        set {
            if (!this.HasTabs) return;
            var clampedValue = BclCompat.Clamp(value, 0, this.TabCount - 1);
            if (this.SetProperty(ref this._selectedTabIndex, clampedValue)) {
                // Clear filter when switching tabs
                this._selectedFilterValue = string.Empty;
                this.OnPropertyChanged(nameof(this.SelectedFilterValue));

                // Invalidate snapshot when switching tabs
                this._snapshotRevision++;
                this._snapshotTabIndex = -1;
                this._currentSnapshot = [];

                // Recompute available filter values for new tab
                this.UpdateAvailableFilterValuesForCurrentTab();
                this.FilterItems();
                this.SelectedTabChanged?.Invoke(this, EventArgs.Empty);
            }
        }
    }

    /// <summary> Event raised when selected tab changes </summary>
    public event EventHandler? SelectedTabChanged;

    /// <summary>
    ///     Sets a callback to run once after the initial items load completes.
    ///     Used for post-load mutations like setting initial selection.
    /// </summary>
    public void SetInitialLoadCallback(Action callback) => this._onInitialLoadComplete = callback;

    /// <summary> Event raised when filtered items collection changes </summary>
    public event EventHandler? FilteredItemsChanged;

    /// <summary> Event raised when selection changes after debounce delay </summary>
    public event EventHandler? SelectionChangedDebounced;

    [RelayCommand]
    private void MoveSelectionUp() {
        if (this.FilteredItems.Count == 0) return;

        if (this.SelectedIndex > 0)
            this.SelectedIndex--;
        else {
            // Wrap to bottom
            this.SelectedIndex = this.FilteredItems.Count - 1;
        }
    }

    [RelayCommand]
    private void MoveSelectionDown() {
        if (this.FilteredItems.Count == 0) return;

        if (this.SelectedIndex < this.FilteredItems.Count - 1)
            this.SelectedIndex++;
        else {
            // Wrap to top
            this.SelectedIndex = 0;
        }
    }

    [RelayCommand]
    private void ClearSearch() => this.SearchText = string.Empty;

    /// <summary>
    ///     Updates the available filter values based on the current tab's filter key selector.
    /// </summary>
    private void UpdateAvailableFilterValuesForCurrentTab() =>
        _ = this.UpdateAvailableFilterValuesForCurrentTabAsync();

    private async Task UpdateAvailableFilterValuesForCurrentTabAsync() {
        if (this.AvailableFilterValues == null) return;

        var revision = this._snapshotRevision;
        var snapshot = await this.GetSnapshotForCurrentTabAsync(CancellationToken.None);
        var values = snapshot
            .Select(s => s.FilterKey)
            .Where(key => !string.IsNullOrEmpty(key))
            .Distinct()
            .OrderBy(key => key)
            .ToList();

        await this._dispatcher.InvokeAsync(() => {
            if (revision != this._snapshotRevision) return;
            this.AvailableFilterValues.Clear();
            foreach (var value in values)
                this.AvailableFilterValues.Add(value);
        }, DispatcherPriority.Background);
    }

    /// <summary>
    ///     Invalidates the cached item snapshot and re-runs the current tab's ItemProvider.
    ///     Used by long-lived (docked) palettes that never rebuild on open.
    /// </summary>
    public void RefreshItems(Func<TItem, string>? preserveSelectionBy = null) {
        this._snapshotRevision++;
        this._currentSnapshot = [];
        this._snapshotTabIndex = -1;
        this.UpdateAvailableFilterValuesForCurrentTab();
        _ = this.FilterItemsAsync(preserveSelectionBy);
    }

    private TabDefinition<TItem>? GetActiveTab(int selectedIndex) =>
        GetActiveTab(this.Tabs, selectedIndex);

    private static TabDefinition<TItem>? GetActiveTab(
        IReadOnlyList<TabDefinition<TItem>>? tabs,
        int selectedIndex
    ) {
        if (tabs is not { Count: > 0 }) return null;

        var index = BclCompat.Clamp(selectedIndex, 0, tabs.Count - 1);
        return tabs[index];
    }

    /// <summary>
    ///     Builds a snapshot for the current tab in Revit context.
    ///     Snapshot is cached per-tab to avoid repeated Revit API access during typing.
    /// </summary>
    private async Task<List<PaletteSearchSnapshot<TItem>>> GetSnapshotForCurrentTabAsync(CancellationToken ct) {
        var tabIndex = this._selectedTabIndex;
        var revision = this._snapshotRevision;
        if (this._snapshotTabIndex == tabIndex)
            return this._currentSnapshot;

        await this._snapshotGate.WaitAsync(ct);
        try {
            if (revision != this._snapshotRevision) return [];
            if (this._snapshotTabIndex == tabIndex)
                return this._currentSnapshot;

            var tab = GetActiveTab(this.Tabs, tabIndex);
            if (tab?.ItemProvider == null)
                return [];

            var snapshot = await PaletteThreading.RunRevitAsync(() => {
                var items = tab.ItemProvider().ToList();
                var filterKeySelector = tab.FilterKeySelector;

                var list = new List<PaletteSearchSnapshot<TItem>>(items.Count);
                foreach (var item in items) {
                    var metadata = this._searchService.BuildMetadata(item);
                    var filterKey = filterKeySelector?.Invoke(item) ?? string.Empty;
                    var usageKey = this._searchService.GetUsageKey(item);
                    list.Add(new PaletteSearchSnapshot<TItem>(item, metadata, filterKey, usageKey));
                }

                return list;
            }, CancellationToken.None);

            // Query cancellation does not invalidate completed document acquisition.
            if (revision != this._snapshotRevision || snapshot == null) return [];

            this._currentSnapshot = snapshot;
            this._snapshotTabIndex = tabIndex;
            return snapshot;
        } finally {
            this._snapshotGate.Release();
        }
    }

    /// <summary>
    ///     Filters items using 3-stage filtering: Tab -> Category Filter -> Search
    /// </summary>
    private void FilterItems() => _ = this.FilterItemsAsync();

    private async Task FilterItemsAsync(Func<TItem, string>? preserveSelectionBy = null) {
        this._filterCts?.Cancel();
        this._filterCts?.Dispose();
        this._filterCts = new CancellationTokenSource();

        var token = this._filterCts.Token;
        var sequence = Interlocked.Increment(ref this._filterSequence);

        var selectedTabIndex = this._selectedTabIndex;
        var selectedFilterValue = this.SelectedFilterValue;
        var searchText = this.SearchText;
        var tabs = this.Tabs;

        try {
            if (token.IsCancellationRequested) return;

            var snapshot = await this.GetSnapshotForCurrentTabAsync(token);
            var activeTab = GetActiveTab(tabs, selectedTabIndex);
            var currentFilterKeySelector = activeTab?.FilterKeySelector;

            var filteredSnapshots = snapshot;
            if (currentFilterKeySelector != null && !string.IsNullOrEmpty(selectedFilterValue)) {
                filteredSnapshots = snapshot
                    .Where(s => s.FilterKey == selectedFilterValue)
                    .ToList();
            }

            var filteredItems = await PaletteThreading.RunBackgroundAsync(
                () => this._searchService.Filter(searchText, filteredSnapshots),
                token);

            if (token.IsCancellationRequested) return;

            await this._dispatcher.InvokeAsync(() => {
                if (token.IsCancellationRequested) return;
                if (sequence != this._filterSequence) return;

                var key = this.SelectedItem is { } selected ? preserveSelectionBy?.Invoke(selected) : null;
                var selectedIndex = key is null ? -1 :
                    filteredItems.FindIndex(item => preserveSelectionBy!(item) == key);
                UpdateCollectionEfficiently(this.FilteredItems, filteredItems);

                this.SelectedIndex = filteredItems.Count == 0 ? -1 : Math.Max(0, selectedIndex);
                this.SelectedItem = this.SelectedIndex < 0 ? default : filteredItems[this.SelectedIndex];

                // Run initial load callback if set (e.g., to select a different item)
                if (this._isInitialLoad && this._onInitialLoadComplete != null) {
                    this._onInitialLoadComplete.Invoke();
                    this._onInitialLoadComplete = null; // Clear after use
                }

                // Notify that filtered items have changed
                this.FilteredItemsChanged?.Invoke(this, EventArgs.Empty);

                // Mark initial load as complete
                this._isInitialLoad = false;
            }, DispatcherPriority.Render);
        } catch (OperationCanceledException) {
            // Swallow cancellations
        }
    }

    /// <summary>
    ///     Retains row slots without Reset or Move notifications. Tail edits avoid
    ///     the index-shifting mixed batches that previously broke WPF virtualization.
    /// </summary>
    private static void UpdateCollectionEfficiently(ObservableCollection<TItem> target, List<TItem> source) {
        if (ReferenceEquals(target, source)) return;
        if (target.Count == source.Count && target.SequenceEqual(source)) return;

        while (target.Count > source.Count)
            target.RemoveAt(target.Count - 1);
        for (var i = 0; i < source.Count; i++) {
            if (i == target.Count) target.Add(source[i]);
            else if (!ReferenceEquals(target[i], source[i])) target[i] = source[i];
        }
    }

    /// <summary>
    ///     Records usage of the selected item
    /// </summary>
    public void RecordUsage() {
        if (this.SelectedItem != null)
            this._searchService.RecordUsage(this.SelectedItem);
    }
#nullable disable

    #region Property Change Handlers

    partial void OnSearchTextChanged(string value) {
        this._filterCts?.Cancel();
        // "sh: 501" switches to the Sheets tab and searches "501" — scoping lives in the
        // search language (VSCode `>`/`@`, Raycast style) instead of extra chrome.
        if (this.TryApplyTabToken(value)) return;

        // If search is cleared, filter immediately (no debounce)
        if (string.IsNullOrWhiteSpace(value)) {
            this._debounceTimer.Stop();
            this.FilterItems();
            return;
        }

        // Otherwise, restart debounce timer
        this._debounceTimer.Stop();
        this._debounceTimer.Start();
    }

    /// <summary>
    ///     If the text starts with "token:" where token is a prefix of a tab name,
    ///     switches to that tab and strips the token from the search text.
    ///     Returns true when handled (SearchText was rewritten and will re-enter the handler).
    /// </summary>
    private bool TryApplyTabToken(string value) {
        if (!this.HasTabs || this.Tabs is null || string.IsNullOrEmpty(value)) return false;

        var colon = value.IndexOf(':');
        if (colon <= 0) return false;

        var token = value.Substring(0, colon).Trim();
        if (token.Length == 0 || token.Contains(" ")) return false;

        for (var i = 0; i < this.Tabs.Count; i++) {
            if (!this.Tabs[i].Name.StartsWith(token, StringComparison.OrdinalIgnoreCase)) continue;

            this.SelectedTabIndex = i;
            this.SearchText = value.Substring(colon + 1).TrimStart();
            return true;
        }

        return false;
    }

    partial void OnSelectedItemChanged(TItem value) {
        // Restart selection debounce timer
        this._selectionDebounceTimer.Stop();
        this._selectionDebounceTimer.Start();
    }

    partial void OnSelectedIndexChanged(int value) {
        // Update selected item based on index
        if (value >= 0 && value < this.FilteredItems.Count)
            this.SelectedItem = this.FilteredItems[value];
        else
            this.SelectedItem = default;
    }

    /// <summary>
    ///     Invalidates the cached items for a specific tab, forcing a reload on next access.
    ///     Useful when external state changes require refreshing the tab's data.
    /// </summary>
    public void InvalidateTabCache(int tabIndex) {
        if (tabIndex == this._selectedTabIndex) this._snapshotRevision++;
        if (this._snapshotTabIndex == tabIndex) {
            this._snapshotTabIndex = -1;
            this._currentSnapshot = [];
        }

        // If we're currently on the invalidated tab, trigger a refresh
        if (tabIndex == this._selectedTabIndex) {
            this.FilterItems();
            this.UpdateAvailableFilterValuesForCurrentTab();
        }
    }

    #endregion
}
