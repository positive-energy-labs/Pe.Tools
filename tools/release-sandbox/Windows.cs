using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
public static class PeWindows {
  delegate bool Callback(IntPtr hwnd, IntPtr lparam);
  delegate void EventCallback(IntPtr hook, uint evt, IntPtr hwnd, int objectId, int childId, uint threadId, uint time);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr lparam);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, EventCallback callback, uint process, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] static extern int GetMessage(out Message msg, IntPtr hwnd, uint min, uint max);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint id, uint msg, IntPtr wparam, IntPtr lparam);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder text, ref uint length);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr handle, int kind, IntPtr info, int size, out int returned);
  [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr Hwnd; public uint Msg; public IntPtr Wparam, Lparam; public uint Time; public int X,Y; public uint Private; }
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  public sealed class Window {
    public string Handle, Class, Title;
    public uint Pid;
    public bool Visible, Displayed;
    public Rect Bounds;
  }
  public sealed class ProcessEvidence { public uint Pid, ParentPid; public string Executable, CommandLine, StartUtc, Error; }
  public sealed class EventEvidence { public string AtUtc, InstalledVersion; public Window Window; public ProcessEvidence[] Ancestry; }
  public sealed class ForegroundEvidence { public bool WindowSeen; public List<string> Taken = new List<string>(); }
  static readonly ConcurrentQueue<EventEvidence> events = new ConcurrentQueue<EventEvidence>();
  static EventCallback callback;
  static Thread pump;
  static uint pumpId;
  static int dropped;
  static string manifest;
  static Exception startError;

  static Window ReadWindow(IntPtr hwnd) {
    var name = new StringBuilder(256); GetClassName(hwnd, name, name.Capacity);
    var title = new StringBuilder(256); GetWindowText(hwnd, title, title.Capacity);
    uint pid; GetWindowThreadProcessId(hwnd, out pid);
    Rect rect; GetWindowRect(hwnd, out rect);
    int cloaked; if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) != 0) cloaked = -1;
    var visible = IsWindowVisible(hwnd);
    var left = GetSystemMetrics(76); var top = GetSystemMetrics(77);
    var onScreen = rect.Right > left && rect.Left < left + GetSystemMetrics(78) && rect.Bottom > top && rect.Top < top + GetSystemMetrics(79);
    return new Window { Handle=hwnd.ToInt64().ToString("X"), Class=name.ToString(), Title=title.ToString(), Pid=pid,
      Visible=visible, Bounds=rect, Displayed=visible && !IsIconic(hwnd) && cloaked == 0 && onScreen };
  }

  static string ReadCommandLine(IntPtr handle) {
    var size = 65536 + 16; var buffer = Marshal.AllocHGlobal(size);
    try {
      int returned;
      if (NtQueryInformationProcess(handle, 60, buffer, size, out returned) != 0) return null;
      return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), (ushort)Marshal.ReadInt16(buffer) / 2);
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  public static ProcessEvidence ProcessAt(uint pid) {
    var result = new ProcessEvidence { Pid=pid };
    try { using (var process = Process.GetProcessById((int)pid)) result.StartUtc = process.StartTime.ToUniversalTime().ToString("o"); }
    catch (Exception e) { result.Error = e.GetType().Name; }
    var handle = OpenProcess(0x1400, false, pid);
    if (handle == IntPtr.Zero) { result.Error = "OpenProcess:" + Marshal.GetLastWin32Error(); return result; }
    var basic = Marshal.AllocHGlobal(6 * IntPtr.Size);
    try {
      var path = new StringBuilder(32768); var length = (uint)path.Capacity; int returned;
      if (QueryFullProcessImageName(handle, 0, path, ref length)) result.Executable = path.ToString();
      if (NtQueryInformationProcess(handle, 0, basic, 6 * IntPtr.Size, out returned) == 0) result.ParentPid = (uint)Marshal.ReadIntPtr(basic, 5 * IntPtr.Size).ToInt64();
      result.CommandLine = ReadCommandLine(handle);
    } finally { Marshal.FreeHGlobal(basic); CloseHandle(handle); }
    return result;
  }

  static ProcessEvidence[] Chain(uint pid) {
    var chain = new List<ProcessEvidence>(); var seen = new HashSet<uint>();
    while (pid != 0 && seen.Add(pid) && chain.Count < 20) {
      var item = ProcessAt(pid);
      if (chain.Count > 0 && item.StartUtc != null && chain[chain.Count-1].StartUtc != null &&
          DateTime.Parse(item.StartUtc) > DateTime.Parse(chain[chain.Count-1].StartUtc)) break;
      chain.Add(item); pid = item.ParentPid;
    }
    return chain.ToArray();
  }

  static string InstalledVersion() {
    try { return Regex.Match(File.ReadAllText(manifest), "\"version\": *\"([^\"]+)\"").Groups[1].Value; }
    catch (IOException) { return null; }
    catch (UnauthorizedAccessException) { return null; }
  }

  public static void StartEvents(string installedManifest) {
    if (pump != null) throw new InvalidOperationException("Hook already started");
    manifest = installedManifest;
    var ready = new ManualResetEvent(false);
    pump = new Thread(() => {
      pumpId = GetCurrentThreadId();
      callback = (hook, evt, hwnd, obj, child, thread, time) => {
        if ((evt != 0x8000 && evt != 0x8002) || obj != 0 || child != 0 || hwnd == IntPtr.Zero) return;
        var window = ReadWindow(hwnd);
        if (!window.Displayed || (window.Class != "ConsoleWindowClass" && window.Class != "CASCADIA_HOSTING_WINDOW_CLASS" && window.Class != "PseudoConsoleWindow")) return;
        if (events.Count >= 20000) { Interlocked.Increment(ref dropped); return; }
        events.Enqueue(new EventEvidence { AtUtc=DateTime.UtcNow.ToString("o"), InstalledVersion=InstalledVersion(), Window=window, Ancestry=Chain(window.Pid) });
      };
      var eventHook = SetWinEventHook(0x8000, 0x8002, IntPtr.Zero, callback, 0, 0, 0);
      if (eventHook == IntPtr.Zero) startError = new InvalidOperationException("SetWinEventHook failed");
      ready.Set();
      if (eventHook != IntPtr.Zero) { Message msg; while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {} UnhookWinEvent(eventHook); }
    });
    pump.IsBackground = true; pump.SetApartmentState(ApartmentState.STA); pump.Start();
    if (!ready.WaitOne(5000)) throw new TimeoutException("Hook startup");
    if (startError != null) throw startError;
  }
  public static EventEvidence[] DrainEvents() { var result = new List<EventEvidence>(); EventEvidence item; while (events.TryDequeue(out item)) result.Add(item); return result.ToArray(); }
  public static int DroppedEvents() { return dropped; }
  public static void StopEvents() { if (pump != null) { PostThreadMessage(pumpId, 0x12, IntPtr.Zero, IntPtr.Zero); if (!pump.Join(5000)) throw new TimeoutException("Hook retirement"); pump = null; } }

  public static Window[] Find(string title, bool displayed) {
    var found = new List<Window>();
    EnumWindows((hwnd, unused) => {
      var window = ReadWindow(hwnd);
      if (window.Title == title && (window.Displayed || !displayed)) found.Add(window);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  static string ProcessName(uint pid) { try { using (var process = Process.GetProcessById((int)pid)) return process.ProcessName; } catch (ArgumentException) { return "exited"; } }
  public static void BringToFront(IntPtr hwnd) { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); SetForegroundWindow(hwnd); }
  public static string ForegroundProcess() { uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid == 0 ? null : ProcessName(pid); }

  public static ForegroundEvidence WatchForeground(string title, int settleMilliseconds, int limitMilliseconds) {
    var result = new ForegroundEvidence(); var elapsed = Stopwatch.StartNew(); var settle = new Stopwatch();
    var last = GetForegroundWindow(); long nextLook = 0;
    while (elapsed.ElapsedMilliseconds < limitMilliseconds && settle.ElapsedMilliseconds < settleMilliseconds) {
      var current = GetForegroundWindow();
      if (current != last && current != IntPtr.Zero) { last = current; result.Taken.Add(ForegroundProcess()); }
      if (!result.WindowSeen && elapsed.ElapsedMilliseconds >= nextLook) {
        nextLook = elapsed.ElapsedMilliseconds + 100;
        if (Find(title, false).Length > 0) { result.WindowSeen = true; settle.Start(); }
      }
      Thread.Sleep(3);
    }
    return result;
  }
}
