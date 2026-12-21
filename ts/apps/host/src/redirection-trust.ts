import { execHostFile } from "@pe/host-internal/host-child";

export type RedirectionTrust = "enforced" | "audit" | "off";

const redirectionTrustOf = (flags: number): RedirectionTrust =>
  flags & 1 ? "enforced" : flags & 2 ? "audit" : "off";

const script = (pid: number) =>
  `$ErrorActionPreference='Stop'; Add-Type 'using System; using System.Runtime.InteropServices; public class G { [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool i, int p); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetProcessMitigationPolicy(IntPtr h, int p, ref uint b, UIntPtr s); }'; $h=[G]::OpenProcess(0x1000,$false,${pid}); if($h -eq [IntPtr]::Zero){throw 'open failed'}; [uint32]$f=0; $ok=[G]::GetProcessMitigationPolicy($h,16,[ref]$f,[UIntPtr]::new(4)); [G]::CloseHandle($h)|Out-Null; if(-not $ok){throw 'policy read failed'}; $f`;

async function readRedirectionTrust(pid = process.pid): Promise<RedirectionTrust | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execHostFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script(pid)],
      { windowsHide: true, timeout: 15_000 },
    );
    const flags = Number.parseInt(stdout.trim(), 10);
    return Number.isNaN(flags) ? null : redirectionTrustOf(flags);
  } catch (error) {
    console.warn("ts/apps/host/src/redirection-trust.ts: fallback after failure", error);
    return null;
  }
}

let own: Promise<RedirectionTrust | null> | undefined;
export const hostRedirectionTrust = () => (own ??= readRedirectionTrust());
