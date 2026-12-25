# Makes an Access 97 load report from a table description, or prints one table of it. Only 32-bit Windows PowerShell has the Jet driver.
param([Parameter(Mandatory)][string]$Path, [string]$TablesJson, [string]$Read)
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Run this in 32-bit Windows PowerShell (SysWOW64).' }
$source = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$Path"
if ($TablesJson) {
  $catalog = New-Object -ComObject ADOX.Catalog
  $null = $catalog.Create("$source;Jet OLEDB:Engine Type=4")
  $catalog.ActiveConnection.Close()
}
$connection = [Data.OleDb.OleDbConnection]::new($source)
$connection.Open()
try {
  $command = $connection.CreateCommand()
  if ($Read) {
    $command.CommandText = "SELECT * FROM [$Read]"
    $reader = $command.ExecuteReader()
    $rows = @(while ($reader.Read()) {
      $row = [ordered]@{}
      for ($i = 0; $i -lt $reader.FieldCount; $i++) {
        $value = $reader.GetValue($i)
        $row[$reader.GetName($i)] = if ($value -is [DBNull]) { $null } elseif ($value -is [byte[]]) { @{ base64 = [Convert]::ToBase64String($value) } } else { $value }
      }
      [pscustomobject]$row
    })
    [Console]::Out.WriteLine((ConvertTo-Json @{ rows = $rows } -Depth 5 -Compress))
    return
  }
  foreach ($table in (Get-Content -LiteralPath $TablesJson -Raw | ConvertFrom-Json)) {
    $command.CommandText = "CREATE TABLE [$($table.name)] ($(($table.columns.PSObject.Properties | ForEach-Object { "[$($_.Name)] $($_.Value)" }) -join ', '))"
    $null = $command.ExecuteNonQuery()
    foreach ($row in $table.rows) {
      $cells = @($row.PSObject.Properties)
      $insert = $connection.CreateCommand()
      $insert.CommandText = "INSERT INTO [$($table.name)] ($(($cells | ForEach-Object { "[$($_.Name)]" }) -join ', ')) VALUES ($(($cells | ForEach-Object { '?' }) -join ', '))"
      foreach ($cell in $cells) {
        $parameter = $insert.CreateParameter()
        if ($cell.Value -is [psobject] -and $cell.Value.PSObject.Properties['base64']) {
          $parameter.OleDbType = 'LongVarBinary'; $parameter.Value = [Convert]::FromBase64String($cell.Value.base64)
        } else { $parameter.Value = $cell.Value }
        $null = $insert.Parameters.Add($parameter)
      }
      $null = $insert.ExecuteNonQuery()
    }
  }
} finally { $connection.Dispose() }
