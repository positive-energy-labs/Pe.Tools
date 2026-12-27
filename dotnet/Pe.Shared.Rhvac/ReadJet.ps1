$ErrorActionPreference='Stop'
if([IntPtr]::Size -ne 4){throw 'Jet reader requires a 32-bit process.'}
Add-Type -AssemblyName System.Data
function Read-Database([string]$InputPath,[string]$OutputPath){
$builder = New-Object System.Data.Odbc.OdbcConnectionStringBuilder
$builder['Driver']='Microsoft Access Driver (*.mdb)'
$builder['Dbq']=[IO.Path]::GetFullPath($InputPath)
$builder['ReadOnly']='1'; $builder['Uid']='Admin'; $builder['Pwd']=''
$connection=New-Object System.Data.Odbc.OdbcConnection($builder.ConnectionString)
try {
 $connection.Open(); $tables=[ordered]@{}
 foreach($schemaRow in $connection.GetSchema('Tables').Rows){
  if($schemaRow.TABLE_TYPE -ne 'TABLE'){continue}
  $name=[string]$schemaRow.TABLE_NAME
  $data=New-Object System.Data.DataTable
  $adapter=New-Object System.Data.Odbc.OdbcDataAdapter(('SELECT * FROM ['+$name.Replace(']',']]')+']'),$connection)
  try{[void]$adapter.Fill($data)}finally{$adapter.Dispose()}
  $columns=@(foreach($col in $data.Columns){[ordered]@{name=$col.ColumnName;type=$col.DataType.FullName;nullable=$col.AllowDBNull}})
  $rows=@(foreach($r in $data.Rows){
   $row=[ordered]@{}
   foreach($col in $data.Columns){
    $v=$r[$col]
    if($v -is [DBNull]){$v=$null}
    elseif($v -is [byte[]]){$v=[ordered]@{binary=[Convert]::ToBase64String($v)}}
    elseif($v -is [DateTime]){$v=$v.ToString('o')}
    elseif($v -is [single] -or $v -is [double]){
     if([double]::IsNaN($v)){$v=[ordered]@{'$number'='NaN'}}
     elseif([double]::IsPositiveInfinity($v)){$v=[ordered]@{'$number'='+Infinity'}}
     elseif([double]::IsNegativeInfinity($v)){$v=[ordered]@{'$number'='-Infinity'}}
     else{$v=[double]$v}
    }
    $row[$col.ColumnName]=$v
   }
   $row
  })
  $tables[$name]=[ordered]@{columns=$columns;rows=$rows}
 }
 [IO.File]::WriteAllText($OutputPath,($tables | ConvertTo-Json -Depth 30),[Text.UTF8Encoding]::new($false))
}finally{$connection.Dispose()}
}
while($null -ne ($name=[Console]::In.ReadLine())){
 $output=Join-Path $PSScriptRoot ($name+'.json')
 try{Read-Database (Join-Path $PSScriptRoot ($name+'.mdb')) $output;$reply='ok'}
 catch{
  $cause=$_.Exception.GetBaseException();$message=$cause.Message;$reply='failed'
  if($cause -is [System.Data.Odbc.OdbcException] -and $cause.Errors.Count -gt 0){
   $message=$cause.Errors[0].Message
   $reply=if($cause.Errors[0].SQLState.StartsWith('IM')){'driver'}else{'database'}
  }
  [IO.File]::WriteAllText($output,$message,[Text.UTF8Encoding]::new($false))
 }
 [Console]::Out.WriteLine($reply)
}
