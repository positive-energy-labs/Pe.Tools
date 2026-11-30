param([long] $Window, [string] $Name64)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr] $Window)
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Name64))
$property = [Windows.Automation.AutomationElement]::NameProperty
if ($name.StartsWith('id:')) {
    $property = [Windows.Automation.AutomationElement]::AutomationIdProperty
    $name = $name.Substring(3)
}
$prefix = $null
if ($name.StartsWith('prefix:')) {
    $prefix = $name.Substring(7)
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text)
} else {
    $condition = [Windows.Automation.PropertyCondition]::new($property, $name)
}
$result = @($root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition) | ForEach-Object {
    $current = $_.Current
    if ($prefix -and -not $current.Name.StartsWith($prefix, [StringComparison]::Ordinal)) { return }
    $point = [Windows.Point]::new()
    $clickable = $_.TryGetClickablePoint([ref] $point)
    $selection = $null
    $selectable = $_.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref] $selection)
    [pscustomobject] @{
        kind = $current.ControlType.ProgrammaticName
        pid = $current.ProcessId
        enabled = $current.IsEnabled
        visible = -not $current.IsOffscreen
        selected = $(if ($selectable) { $selection.Current.IsSelected })
        name = $current.Name
        bounds = @($current.BoundingRectangle.Left, $current.BoundingRectangle.Top,
            $current.BoundingRectangle.Right, $current.BoundingRectangle.Bottom)
        point = if ($clickable) { @( [int] $point.X, [int] $point.Y ) }
    }
})
ConvertTo-Json -InputObject $result -Compress -Depth 4
