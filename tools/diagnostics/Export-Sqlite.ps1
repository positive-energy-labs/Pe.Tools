function Export-OfflineSqlite([string]$path, [string]$target, [bool]$hostRunning) {
  if (![IO.File]::Exists($path)) { return 'No database was found.' }
  if ($hostRunning) { return 'Host running. Database capture requires the host to be stopped.' }
  if ((Get-Item -LiteralPath $path).Length -gt $MaxBinaryBytes) { return 'Database exceeds the export size limit.' }
  try { $guard = [IO.File]::Open($path, 'Open', 'Read', 'Read') }
  catch [IO.IOException] {
    # A writer may have started during collection. A shared read does not exclude that writer.
    if (($_.Exception.HResult -band 0xffff) -in 32,33) { return 'Database has an open writer.' }
    throw
  }
  try {
    if ([IO.File]::Exists($path + '-wal') -or [IO.File]::Exists($path + '-journal')) {
      return 'Database has a journal or WAL. Capture requires a closed, checkpointed database.'
    }
    if (!('PeDiagnostics.SqliteRows' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace PeDiagnostics {
    public static class SqliteRows {
        const string Sqlite = "winsqlite3.dll";
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int count, out IntPtr stmt, IntPtr tail);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_step(IntPtr stmt);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_column_count(IntPtr stmt);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern IntPtr sqlite3_column_name(IntPtr stmt, int column);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_column_type(IntPtr stmt, int column);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern IntPtr sqlite3_column_text(IntPtr stmt, int column);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_column_bytes(IntPtr stmt, int column);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_finalize(IntPtr stmt);
        [DllImport(Sqlite, CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_close(IntPtr db);

        public sealed class Row {
            public string Table;
            public Dictionary<string, string> Values;
        }

        static byte[] Utf8(string value) { return Encoding.UTF8.GetBytes(value + "\0"); }

        static string Text(IntPtr value, int bytes) {
            if (value == IntPtr.Zero) return null;
            byte[] copy = new byte[bytes];
            Marshal.Copy(value, copy, 0, bytes);
            return Encoding.UTF8.GetString(copy);
        }

        static string ColumnName(IntPtr stmt, int index) {
            IntPtr pointer = sqlite3_column_name(stmt, index);
            int bytes = 0;
            while (Marshal.ReadByte(pointer, bytes) != 0) bytes++;
            return Text(pointer, bytes);
        }

        static IEnumerable<Dictionary<string, string>> Query(IntPtr db, string sql, int maxValueBytes) {
            IntPtr stmt;
            if (sqlite3_prepare_v2(db, Utf8(sql), -1, out stmt, IntPtr.Zero) != 0)
                throw new InvalidOperationException("SQLite could not prepare the diagnostic read.");
            try {
                int code;
                while ((code = sqlite3_step(stmt)) == 100) {
                    var values = new Dictionary<string, string>();
                    for (int i = 0; i < sqlite3_column_count(stmt); ++i) {
                        var type = sqlite3_column_type(stmt, i);
                        var name = ColumnName(stmt, i);
                        var text = type == 4 ? IntPtr.Zero : sqlite3_column_text(stmt, i);
                        var bytes = sqlite3_column_bytes(stmt, i);
                        values[name] = type == 4 ? "[blob, " + bytes + " bytes]"
                            : bytes > maxValueBytes ? "[value exceeds export limit, " + bytes + " bytes]"
                            : Text(text, bytes);
                    }
                    yield return values;
                }
                if (code != 101) throw new InvalidOperationException("SQLite could not finish the diagnostic read.");
            } finally { sqlite3_finalize(stmt); }
        }

        public static IEnumerable<Row> Read(string path, int maxValueBytes) {
            IntPtr db;
            // READONLY | NOMUTEX. The collector holds a Windows read handle that denies writes.
            int code = sqlite3_open_v2(Utf8(path), out db, 1 | 0x8000, IntPtr.Zero);
            try {
                if (code != 0) throw new InvalidOperationException("SQLite could not open the read-only snapshot.");
                foreach (var table in Query(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", 4096)) {
                    string name = table["name"];
                    string identifier = "\"" + name.Replace("\"", "\"\"") + "\"";
                    foreach (var row in Query(db, "SELECT * FROM " + identifier, maxValueBytes))
                        yield return new Row { Table = name, Values = row };
                }
            } finally { if (db != IntPtr.Zero) sqlite3_close(db); }
        }
    }
}
'@
    }
    New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
    $writer = [IO.StreamWriter]::new($target, $false, [Text.UTF8Encoding]::new($false))
    try {
      $written = 0L
      foreach ($row in [PeDiagnostics.SqliteRows]::Read($path, [int][Math]::Min($MaxFileBytes, 4MB))) {
        if (Test-CredentialPath $row.Table) { continue }
        $cells = [ordered]@{}
        foreach ($cell in $row.Values.GetEnumerator()) {
          $safeKey = Protect-ExportText $cell.Key
          $fieldName = if ($cell.Key -eq 'value' -and $row.Values.ContainsKey('key')) {
            $row.Values['key']
          } else { $cell.Key }
          if ($fieldName -match ('^' + $credentialKey + '$') -and (Test-SecretValue $fieldName $cell.Value $true)) {
            $cells[$safeKey] = '<redacted>'
          } else {
            $cells[$safeKey] = if ($null -ne $cell.Value) { Protect-ExportText $cell.Value } else { $null }
          }
        }
        $line = @{ table = (Protect-ExportText $row.Table); values = $cells } | ConvertTo-Json -Depth 5 -Compress
        $written += [Text.Encoding]::UTF8.GetByteCount($line) + 2
        if ($written -gt $MaxBinaryBytes) {
          return 'Read-only table export reached the archive size limit.'
        }
        $writer.WriteLine($line)
      }
    } finally { $writer.Dispose() }
    return 'Read-only logical copy of the closed database. Blobs are described by size.'
  } finally { $guard.Dispose() }
}
