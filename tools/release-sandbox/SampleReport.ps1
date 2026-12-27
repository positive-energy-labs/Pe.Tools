# Writes a made-up load report: a Jet database with the tables a reader needs. Only 32-bit Windows PowerShell has the Jet driver.
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Run this in 32-bit Windows PowerShell (SysWOW64).' }
$source = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$Path"
$catalog = New-Object -ComObject ADOX.Catalog
$null = $catalog.Create($source)
$catalog.ActiveConnection.Close()
$connection = [Data.OleDb.OleDbConnection]::new($source)
$connection.Open()
try {
  foreach ($sql in 'CREATE TABLE [Project] ([ProjectTitle] TEXT(50))', "INSERT INTO [Project] VALUES ('Sample house')",
    'CREATE TABLE [Room] ([Identifier] INT, [Number] INT, [Description] TEXT(50))',
    'CREATE TABLE [System] ([Identifier] INT, [Number] INT, [Description] TEXT(50))', "INSERT INTO [System] VALUES (1, 1, 'Sample system')") {
    $command = $connection.CreateCommand(); $command.CommandText = $sql; $null = $command.ExecuteNonQuery(); $command.Dispose()
  }
} finally { $connection.Dispose() }
