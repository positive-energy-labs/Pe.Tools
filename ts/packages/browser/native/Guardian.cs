
using System;
using System.ComponentModel;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;
public static class PeBrowserJob {
 [StructLayout(LayoutKind.Sequential)] struct STARTUPINFO { public int cb; public IntPtr reserved, desktop, title; public int x,y,xs,ys,xc,yc,fill,flags; public short show,reserved2; public IntPtr reserved3,stdin,stdout,stderr; }
 [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process, thread; public uint pid,tid; }
 [StructLayout(LayoutKind.Sequential)] struct BASIC { public long perProcess,perJob; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
 [StructLayout(LayoutKind.Sequential)] struct IO { public ulong a,b,c,d,e,f; }
 [StructLayout(LayoutKind.Sequential)] struct EXTENDED { public BASIC basic; public IO io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
 [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref EXTENDED i,uint n);
 [DllImport("kernel32", SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFO si,out PROCESS_INFORMATION pi);
 [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern void GetStartupInfo(out STARTUPINFO info);
 [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
 [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 [DllImport("kernel32")] static extern uint ResumeThread(IntPtr t);
 [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr p,uint e);
 [DllImport("kernel32")] public static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
 [DllImport("kernel32",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j,int c,IntPtr data,uint size,out uint length);
 [DllImport("kernel32",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32",SetLastError=true)] static extern bool TerminateJobObject(IntPtr j,uint code);
 static System.Collections.Generic.List<IntPtr> observed = new System.Collections.Generic.List<IntPtr>();
 static System.Collections.Generic.List<uint> observedIds = new System.Collections.Generic.List<uint>();
 public static string Timeline;
 static void CaptureJob() {
  IntPtr data=Marshal.AllocHGlobal(8+IntPtr.Size*1024); uint length;
  try { if(!QueryInformationJobObject(job,3,data,(uint)(8+IntPtr.Size*1024),out length)) throw new Win32Exception();
   int count=Marshal.ReadInt32(data,4); for(int i=0;i<count;i++) { uint pid=(uint)Marshal.ReadIntPtr(data,8+i*IntPtr.Size).ToInt64(); if(observedIds.Contains(pid)) continue; IntPtr h=OpenProcess(0x100000,false,pid); if(h!=IntPtr.Zero) { observed.Add(h); observedIds.Add(pid); } }
  } finally { Marshal.FreeHGlobal(data); }
 }
 public static void Observe(string phase) {
  var active=new System.Collections.Generic.List<uint>(); for(int i=0;i<observed.Count;i++) if(WaitForSingleObject(observed[i],0)==258) active.Add(observedIds[i]);
  System.IO.File.AppendAllText(Timeline,"{\"phase\":\""+phase+"\",\"when\":\""+DateTime.UtcNow.ToString("o")+"\",\"jobActive\":"+(job==IntPtr.Zero ? 0 : ActiveProcesses())+",\"outstanding\":["+string.Join(",",active)+"],\"jobMembers\":["+string.Join(",",observedIds)+"]}\n");
 }
 static IntPtr job, browser;
 static string PipeArguments(out IntPtr read,out IntPtr write) {
  STARTUPINFO info;
  GetStartupInfo(out info);
  // libuv supplies the child CRT descriptor table as count, descriptor flags, then HANDLEs.
  const int readFd = 3, writeFd = 4;
  if(info.reserved3 == IntPtr.Zero || info.reserved2 < sizeof(int))
   throw new InvalidOperationException("Missing inherited Chrome debugging pipes");
  int count = Marshal.ReadInt32(info.reserved3);
  if(count <= writeFd || info.reserved2 < sizeof(int) + count + (writeFd + 1) * IntPtr.Size)
   throw new InvalidOperationException("Incomplete inherited Chrome debugging pipes");
  int handles = sizeof(int) + count;
  read = Marshal.ReadIntPtr(info.reserved3, handles + readFd * IntPtr.Size);
  write = Marshal.ReadIntPtr(info.reserved3, handles + writeFd * IntPtr.Size);
  if(read == IntPtr.Zero || read == new IntPtr(-1) || write == IntPtr.Zero || write == new IntPtr(-1))
   throw new InvalidOperationException("Invalid inherited Chrome debugging pipe handle");
  // Chrome must not inherit the guardian's control/stdout/stderr pipes.
  foreach(int stream in new[] { -10, -11, -12 }) {
   IntPtr handle = GetStdHandle(stream);
   if(handle != IntPtr.Zero && handle != new IntPtr(-1) && !SetHandleInformation(handle, 1, 0))
    throw new Win32Exception();
  }
  return " --remote-debugging-io-pipes=" + (ulong)read.ToInt64() + "," + (ulong)write.ToInt64();
 }
 public static uint Start(string exe,string command,bool debuggingPipe,bool inheritOutput=false) {
  job=CreateJobObject(IntPtr.Zero,null); if(job==IntPtr.Zero) throw new Win32Exception();
  var limits=new EXTENDED(); limits.basic.flags=0x2000;
  if(!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(limits))) throw new Win32Exception();
  var si=new STARTUPINFO(); si.cb=Marshal.SizeOf(si); PROCESS_INFORMATION pi;
  if(inheritOutput) {
   si.flags=0x100; // STARTF_USESTDHANDLES
   // The job's stdin is its owner's control pipe. Keep it out of the payload.
   if(!SetHandleInformation(GetStdHandle(-10),1,0)) throw new Win32Exception();
   si.stdout=GetStdHandle(-11); si.stderr=GetStdHandle(-12);
  }
  IntPtr read = IntPtr.Zero, write = IntPtr.Zero;
  if(debuggingPipe) command += PipeArguments(out read,out write);
  try {
   uint flags=0x08000004u; // CREATE_NO_WINDOW | CREATE_SUSPENDED: never flash Windows Terminal for console children (e.g. node.exe); GUI browsers ignore CREATE_NO_WINDOW.
   if(!CreateProcess(exe,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,debuggingPipe||inheritOutput,flags,IntPtr.Zero,null,ref si,out pi))
    throw new Win32Exception();
  } finally {
   if(debuggingPipe) {
    CloseHandle(read);
    CloseHandle(write);
   }
  }
  if(!AssignProcessToJobObject(job,pi.process)) { TerminateProcess(pi.process,1); CloseHandle(pi.process); CloseHandle(pi.thread); throw new Win32Exception(); }
  ResumeThread(pi.thread); CloseHandle(pi.thread); browser=pi.process; return pi.pid;
 }
 static DateTime stopDeadline;
 static bool ObservedActive() { foreach(IntPtr h in observed) if(WaitForSingleObject(h,0)==258) return true; return false; }
 static int Remaining() { return Math.Max(0,(int)(stopDeadline-DateTime.UtcNow).TotalMilliseconds); }
 static uint ActiveProcesses() {
  IntPtr data=Marshal.AllocHGlobal(48); uint length;
  try { if(!QueryInformationJobObject(job,1,data,48,out length)) throw new Win32Exception(); return (uint)Marshal.ReadInt32(data,40); } finally { Marshal.FreeHGlobal(data); }
 }
 public static bool Stop(bool graceful,int budget) {
  stopDeadline=DateTime.UtcNow.AddMilliseconds(budget);
  if(job!=IntPtr.Zero) CaptureJob(); Observe("stop.begin");
  uint root=browser==IntPtr.Zero ? 0 : WaitForSingleObject(browser,graceful ? (uint)Math.Min(budget/2,Remaining()) : 0); Observe("root.wait."+root);
  if(job!=IntPtr.Zero) {
   CaptureJob();
   if(!TerminateJobObject(job,0)) throw new Win32Exception();
   Observe("job.terminate.requested");
   while(ObservedActive()) { if(Remaining()==0) throw new TimeoutException("Owned process handles did not reach completed exit"); System.Threading.Thread.Sleep(10); }
   Observe("process.handles.signalled");
   foreach(IntPtr h in observed) CloseHandle(h); observed.Clear();
   if(browser!=IntPtr.Zero) { CloseHandle(browser); browser=IntPtr.Zero; }
   // Job accounting retains exited process references; release our signalled handles first.
   while(ActiveProcesses()!=0) { if(Remaining()==0) throw new TimeoutException("Owned job accounting did not reach zero after joined handles were released"); System.Threading.Thread.Sleep(10); }
   Observe("job.empty"); CloseHandle(job); job=IntPtr.Zero;
  }
  if(browser!=IntPtr.Zero) { CloseHandle(browser); browser=IntPtr.Zero; }
  Observe("job.handle.closed"); return !graceful || root==0;
 }
 [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
 [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32First(IntPtr snapshot,ref PROCESSENTRY32 entry);
 [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32Next(IntPtr snapshot,ref PROCESSENTRY32 entry);
 [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr process,int infoClass,IntPtr buffer,uint length,out uint returnLength);
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PROCESSENTRY32 {
  public uint dwSize, cntUsage, th32ProcessID;
  public UIntPtr th32DefaultHeapID;
  public uint th32ModuleID, cntThreads, th32ParentProcessID;
  public int pcPriClassBase;
  public uint dwFlags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile;
 }
 [StructLayout(LayoutKind.Sequential)] struct UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }

 static string ReadProcessCommandLine(uint pid) {
  IntPtr handle=OpenProcess(0x1000,false,pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if(handle==IntPtr.Zero) return null;
  IntPtr buffer=IntPtr.Zero;
  try {
   uint size=4096, needed;
   buffer=Marshal.AllocHGlobal((int)size);
   int status=NtQueryInformationProcess(handle,60,buffer,size,out needed); // ProcessCommandLineInformation
   if((status==unchecked((int)0xC0000004) || status==unchecked((int)0xC0000023)) && needed>size) {
    Marshal.FreeHGlobal(buffer);
    size=needed;
    buffer=Marshal.AllocHGlobal((int)size);
    status=NtQueryInformationProcess(handle,60,buffer,size,out needed);
   }
   if(status!=0) return null;
   var us=(UNICODE_STRING)Marshal.PtrToStructure(buffer,typeof(UNICODE_STRING));
   if(us.Length==0 || us.Buffer==IntPtr.Zero) return null;
   return Marshal.PtrToStringUni(us.Buffer,us.Length/2);
  } finally {
   if(buffer!=IntPtr.Zero) Marshal.FreeHGlobal(buffer);
   CloseHandle(handle);
  }
 }

 // Native Win32 census works even when WMI/CIM is denied (e.g. Windows Sandbox and hardened desktops).
 public static void ProfileAvailable(string profile) {
  try {
   string normalized=System.IO.Path.GetFullPath(profile).Replace('\\','/').ToLowerInvariant();
   IntPtr snapshot=CreateToolhelp32Snapshot(0x00000002,0); // TH32CS_SNAPPROCESS
   if(snapshot==new IntPtr(-1)) throw new Win32Exception();
   try {
    var entry=new PROCESSENTRY32 { dwSize=(uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
    if(!Process32First(snapshot,ref entry)) {
     int err=Marshal.GetLastWin32Error();
     if(err==18) return;
     throw new Win32Exception(err);
    }
    do {
     string name=entry.szExeFile ?? "";
     if(!name.Equals("chrome.exe",StringComparison.OrdinalIgnoreCase) && !name.Equals("msedge.exe",StringComparison.OrdinalIgnoreCase)) continue;
     string command=ReadProcessCommandLine(entry.th32ProcessID);
     if(command!=null && command.Replace('\\','/').ToLowerInvariant().Contains(normalized)) { Environment.ExitCode=2; return; }
    } while(Process32Next(snapshot,ref entry));
    int finalErr=Marshal.GetLastWin32Error();
    if(finalErr!=18) throw new Win32Exception(finalErr);
   } finally { CloseHandle(snapshot); }
  } catch(Exception e) { Console.Error.WriteLine(e); Environment.ExitCode=1; }
 }

 // A task runner's job (vp run: KILL_ON_JOB_CLOSE, no breakaway) kills every descendant when it exits,
 // and CREATE_BREAKAWAY_FROM_JOB is refused there. WMI creates the process from its own host instead,
 // so the child joins no caller job and inherits no caller handle. When WMI is denied (Windows Sandbox
 // or hardened hosts), fall back to explicit CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW so callers
 // whose job permits breakaway (such as pea.exe) still detach cleanly.
 public static void CreateOutsideJob(string cwd,string command) {
  Exception wmiError=null;
  try {
   using(var startup=new System.Management.ManagementClass("Win32_ProcessStartup"))
   using(var info=startup.CreateInstance())
   using(var processes=new System.Management.ManagementClass("Win32_Process")) {
    info["ShowWindow"]=(ushort)0;
    var input=processes.GetMethodParameters("Create");
    input["CommandLine"]=command; input["CurrentDirectory"]=cwd; input["ProcessStartupInformation"]=info;
    var result=processes.InvokeMethod("Create",input,null);
    uint code=(uint)result["ReturnValue"];
    if(code==0) { Console.WriteLine((uint)result["ProcessId"]); return; }
    wmiError=new InvalidOperationException("Win32_Process.Create returned "+code);
   }
  } catch(Exception e) { wmiError=e; }
  var si=new STARTUPINFO(); si.cb=Marshal.SizeOf(si); PROCESS_INFORMATION pi;
  const uint breakawayNoWindow=0x01000000u | 0x08000000u; // CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
  if(CreateProcess(null,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,false,breakawayNoWindow,IntPtr.Zero,cwd,ref si,out pi)) {
   CloseHandle(pi.thread); CloseHandle(pi.process);
   Console.WriteLine(pi.pid);
   return;
  }
  Console.Error.WriteLine(wmiError ?? (Exception)new Win32Exception());
  Environment.ExitCode=1;
 }
 [DllImport("kernel32")] static extern IntPtr GetStdHandle(int n);
 [DllImport("kernel32")] static extern bool ReadFile(IntPtr h,byte[] b,uint n,out uint read,IntPtr ov);
 [DllImport("shell32", CharSet=CharSet.Unicode, SetLastError=true)]
 static extern IntPtr CommandLineToArgvW(string command,out int count);
 [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr memory);

 static bool MatchesApp(string command,string profile,string appSwitch,string appId) {
  if(string.IsNullOrEmpty(command)) return false;
  int count;
  IntPtr argv=CommandLineToArgvW("chrome.exe "+command,out count);
  if(argv==IntPtr.Zero) throw new Win32Exception();
  try {
   bool sameProfile=false, sameApp=false;
   for(int i=1;i<count;i++) {
    string arg=Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv,i*IntPtr.Size));
    sameProfile |= string.Equals(arg,"--user-data-dir="+profile,StringComparison.OrdinalIgnoreCase);
    sameApp |= string.Equals(arg,appSwitch+appId,StringComparison.Ordinal);
   }
   return sameProfile && sameApp;
  } finally { LocalFree(argv); }
 }

 static void SweepApp(string profile,string manifestId) {
  // Chromium's GenerateAppIdFromManifestId hashes the URL twice before encoding it.
  var id=new StringBuilder(32);
  using(var sha=SHA256.Create()) {
   byte[] hash=sha.ComputeHash(sha.ComputeHash(Encoding.UTF8.GetBytes(manifestId)));
   for(int i=0;i<16;i++) id.Append((char)('a'+(hash[i]>>4))).Append((char)('a'+(hash[i]&15)));
  }
  string appId=id.ToString();
  using(var uninstall=Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall",true)) {
   if(uninstall!=null) foreach(string name in uninstall.GetSubKeyNames()) {
    bool owned;
    using(var key=uninstall.OpenSubKey(name))
     owned=key!=null && MatchesApp(key.GetValue("UninstallString") as string,profile,"--uninstall-app-id=",appId);
    if(owned) uninstall.DeleteSubKeyTree(name,false);
   }
  }
  string desktop=Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
  string programs=Environment.GetFolderPath(Environment.SpecialFolder.Programs);
  string[] locations={Path.Combine(programs,"Chrome Apps"),desktop};
  var shellType=Type.GetTypeFromProgID("WScript.Shell",true);
  object shell=Activator.CreateInstance(shellType);
  try {
   foreach(string location in locations) {
    if(!Directory.Exists(location)) continue;
    foreach(string file in Directory.EnumerateFiles(location,"*.lnk")) {
     object link=shellType.InvokeMember("CreateShortcut",BindingFlags.InvokeMethod,null,shell,new object[]{file});
     string args;
     try { args=link.GetType().InvokeMember("Arguments",BindingFlags.GetProperty,null,link,null) as string; }
     finally { Marshal.FinalReleaseComObject(link); }
     if(MatchesApp(args,profile,"--app-id=",appId)) File.Delete(file);
    }
   }
  } finally { Marshal.FinalReleaseComObject(shell); }
 }

 static void RunJob(string exe,string command) {
  var cancel=new System.Threading.ManualResetEvent(false);
  var control=new System.Threading.Thread(() => {
   uint read;
   ReadFile(GetStdHandle(-10),new byte[1],1,out read,IntPtr.Zero);
   cancel.Set();
  });
  control.IsBackground=true; control.Start();
  Start(exe,command,false,true);
  try {
   uint status;
   do { status=WaitForSingleObject(browser,10); } while(status==258 && !cancel.WaitOne(0));
   uint code=1;
   if(status==0 && !GetExitCodeProcess(browser,out code)) throw new Win32Exception();
   if(status!=0 && status!=258) throw new Win32Exception();
   CloseHandle(browser); browser=IntPtr.Zero;
   // Keep ownership even if the program leaves a descendant holding its output open.
   while(ActiveProcesses()!=0 && !cancel.WaitOne(10)) {}
   if(cancel.WaitOne(0)) {
    if(!TerminateJobObject(job,1)) throw new Win32Exception();
    while(ActiveProcesses()!=0) System.Threading.Thread.Sleep(5);
    return;
   }
   // Report the payload's status over stdout. A normal guardian exit is always successful.
   Console.WriteLine("\nPEA_PROBE_EXIT "+code);
  } finally {
   if(browser!=IntPtr.Zero) CloseHandle(browser);
   CloseHandle(job);
  }
 }
 [DllImport("kernel32",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h,out uint code);

 public static void Main(string[] a) {
  if(a.Length==3 && a[0]=="--run-job") {
   try { RunJob(a[1],a[2]); }
   catch(Win32Exception) { Console.WriteLine("\nPEA_PROBE_EXIT 1"); }
   return;
  }
  if(a.Length==2 && a[0]=="--profile-available") { ProfileAvailable(a[1]); return; }
  if(a.Length==3 && a[0]=="--create-outside-job") { CreateOutsideJob(a[1],a[2]); return; }
  Timeline=System.IO.Path.Combine(System.IO.Path.GetDirectoryName(a[6]),"guardian-timeline.jsonl");
  bool graceful=false; int budget=int.Parse(a[7]);
  try { uint pid=Start(a[0],a[1],a.Length>8 && a[8]=="--debugging-pipe"); Console.WriteLine(pid); Console.Out.Flush(); uint read; byte[] next=new byte[1]; var command=new StringBuilder(); while(ReadFile(GetStdHandle(-10),next,1,out read,IntPtr.Zero) && read>0 && next[0]!=10 && command.Length<32) command.Append((char)next[0]); if(command.Length>1 && command[0]=='C') { graceful=true; int parsed; if(int.TryParse(command.ToString().Substring(1),out parsed)) budget=Math.Max(1,Math.Min(budget,parsed)); } }
  finally {
   bool gracefulExit=Stop(graceful,budget);
   string ownerFile=Path.Combine(a[3],".pe-browser-owner");
   bool owned=File.Exists(ownerFile) && File.ReadAllText(ownerFile)==a[2];
   string claim=Path.Combine(a[3],".pe-browser-app");
   string uninstalled=Path.Combine(Path.GetDirectoryName(a[6]),"app-uninstalled");
   string profile=a[3].StartsWith(@"\\?\") ? a[3] : @"\\?\"+a[3];
   bool cleaned=false;
   for(int i=0;i<100 && Remaining()>0;i++) { try {
    if(owned && File.Exists(claim)) {
     string manifestId=File.ReadAllText(claim);
     SweepApp(a[3],manifestId);
     if(File.Exists(uninstalled) && File.ReadAllText(uninstalled)==manifestId) File.Delete(claim);
    }
    if(owned && a[4]=="true" && System.IO.Directory.Exists(profile)) System.IO.Directory.Delete(profile,true);
    if(System.IO.File.Exists(a[5]) && System.IO.File.ReadAllText(a[5])==a[2]) System.IO.File.Delete(a[5]);
    Observe("profile.lock.released");
    System.IO.File.WriteAllText(a[6],gracefulExit ? "clean" : "Owned browser required forced termination; graceful profile flush is unproven"); cleaned=true; break;
   } catch(Exception e) { System.IO.File.WriteAllText(a[6],e.ToString()); System.Threading.Thread.Sleep(100); } }
   if(!cleaned) System.IO.File.WriteAllText(a[6],"Owned profile cleanup did not finish within its shutdown budget");
  }
  Observe("guardian.exit");
 }
}
