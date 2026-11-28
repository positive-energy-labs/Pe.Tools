using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace Pe.Revit.Global.Services.Host;

/// <summary>Use the same Windows path identity for digest authorization and checkpoint locks.</summary>
internal static class DigestPaths {
    private const uint BackupSemantics = 0x02000000; // CreateFile opens directories with this flag.

    internal static string DirectoryPrefix(string path) => path.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;

    internal static SafeFileHandle OpenDirectory(string path) {
        var directory = CreateFile(path, 0, FileShare.ReadWrite, IntPtr.Zero, FileMode.Open, BackupSemantics, IntPtr.Zero);
        if (!directory.IsInvalid) return directory;
        var error = Marshal.GetLastWin32Error();
        directory.Dispose();
        throw new Win32Exception(error, "Could not open the digest directory.");
    }

    internal static string FinalDirectory(string path) {
        using var directory = OpenDirectory(path);
        return FinalPath(directory);
    }

    internal static string FinalPath(SafeFileHandle handle) {
        var path = new StringBuilder(512);
        var length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0);
        if (length >= path.Capacity && length <= 32768) {
            path.EnsureCapacity((int)length + 1);
            length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0);
        }
        if (length == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not verify the final digest path.");
        if (length >= path.Capacity)
            throw new IOException("The final digest path is too long.");
        return path.ToString();
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security, FileMode disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
}
