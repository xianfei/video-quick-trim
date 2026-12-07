// Built once on the Windows packaging machine and shipped beside ffmpeg.exe.
using System;
using System.Runtime.InteropServices;

internal static class ProcessControl {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    private static extern int NtSuspendProcess(IntPtr handle);
    [DllImport("ntdll.dll")]
    private static extern int NtResumeProcess(IntPtr handle);

    private static int Main(string[] args) {
        int pid;
        if (args.Length != 2 || !int.TryParse(args[0], out pid) ||
            (args[1] != "pause" && args[1] != "resume")) return 2;
        IntPtr handle = OpenProcess(0x0800 /* PROCESS_SUSPEND_RESUME */, false, pid);
        if (handle == IntPtr.Zero) return 1;
        try {
            return (args[1] == "pause" ? NtSuspendProcess(handle) : NtResumeProcess(handle)) < 0 ? 1 : 0;
        } finally { CloseHandle(handle); }
    }
}
