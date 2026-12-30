using System.Security.Cryptography;
using Pe.Shared.Product;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using Serilog;

namespace Pe.Shared.StorageRuntime;

public enum StoredPolicy { Keep, Discard }

public static class StoredFile {
    [NativeHome("modelRecovery", "machine-file")]
    private const string ModelRecoveryDirectory = "model-recovery";

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool MoveFileEx(string existing, string destination, uint flags);

    public static T? Read<T>(string path, StoredPolicy policy, string place, Func<string, T> decode) =>
        Read(path, policy, place, decode, out _);

    public static T? Read<T>(string path, StoredPolicy policy, string place, Func<string, T> decode, out bool kept) {
        kept = false;
        string text;
        try { text = File.ReadAllText(path); }
        catch (FileNotFoundException) { return default; }
        catch (DirectoryNotFoundException) { return default; }
        catch (Exception exception) {
            kept = policy == StoredPolicy.Keep;
            Log.Warning(exception, "Could not read {Place} at {Path}", place, path);
            return default;
        }
        try { return decode(text); }
        catch (Exception exception) {
            kept = policy == StoredPolicy.Keep;
            Refuse(path, policy, place, exception);
            return default;
        }
    }

    public static void Refuse(string path, StoredPolicy policy, string place, Exception exception) {
        if (policy == StoredPolicy.Discard) {
            try { File.Delete(path); }
            catch (Exception deletion) {
                Log.Warning(deletion, "Could not reset {Place} at {Path} after a decode failure: {Reason}", place, path, exception.Message);
                return;
            }
        }
        Note(path, policy, place, exception);
    }

    public static void Note(string path, StoredPolicy policy, string place, Exception exception) =>
        Log.Warning("Could not decode {Place} at {Path} ({Policy}): {Reason}", place, path, policy, exception.Message);

    public static void KeepModelRecord(string stateRoot, string owner, string document, string raw, string reason) {
        HomeDoor.RequireRecordWrite("Keeping an unreadable model record");
        var bytes = ModelRecordBytes(raw);
        var sha256 = Hash(bytes);
        var suffix = bytes.Length > 0 && bytes[0] == 0xff ? ".utf16le" : ".txt";
        var path = Path.GetFullPath(Path.Combine(stateRoot, ModelRecoveryDirectory, "owner-" + Uri.EscapeDataString(owner), sha256 + suffix));
        if (!File.Exists(path)) {
            try { WriteAtomic(path, bytes); }
            catch (IOException) when (File.Exists(path)) { }
        }
        if (!File.ReadAllBytes(path).SequenceEqual(bytes))
            throw new IOException($"Model recovery file '{path}' does not match the stored record.");
        Log.Warning("Kept unreadable record {Owner} for {Document} before replacement at {Path}: {Reason}",
            owner, document, path, reason);
    }

    public static byte[] ModelRecordBytes(string raw) {
        try { return new UTF8Encoding(false, true).GetBytes(raw); }
        catch (EncoderFallbackException) {
            var bytes = new byte[2 + raw.Length * 2];
            bytes[0] = 0xff;
            bytes[1] = 0xfe;
            for (var i = 0; i < raw.Length; i++) {
                bytes[2 + i * 2] = (byte)raw[i];
                bytes[3 + i * 2] = (byte)(raw[i] >> 8);
            }
            return bytes;
        }
    }

    private static string Hash(byte[] bytes) {
        using var sha = SHA256.Create();
        return Hex(sha.ComputeHash(bytes));
    }

    private static string Hex(byte[] digest) => BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();

    public static void WriteAtomic(string path, byte[] bytes, bool overwrite = false) {
        var folder = Path.GetDirectoryName(Path.GetFullPath(path))!;
        Directory.CreateDirectory(folder);
        var temporary = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".tmp");
        try {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            if (overwrite) {
                if (!MoveFileEx(temporary, path, 1)) throw new IOException("Atomic replace failed", new Win32Exception(Marshal.GetLastWin32Error()));
            } else File.Move(temporary, path);
        } finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }
}
