export const INTEROP = `using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Text;
using System.Threading;

public static class GdharnessDesktop {
  const uint GenericAll = 0x10000000;
  const int UseStdHandles = 0x100;
  const int UseShowWindow = 0x1;
  const short ShowNoActivate = 4;
  const uint CreateNoWindow = 0x08000000;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb;
    public string reserved;
    public string desktop;
    public string title;
    public int x, y, xSize, ySize, xCount, yCount, fill, flags;
    public short show, reservedSize;
    public IntPtr reservedBytes, input, output, error;
  }

  // The attribute list names the handles a process inherits: inheriting every handle would give an engine
  // the pipe of another engine started at the same moment, held open until both ended.
  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx {
    public StartupInfo startup;
    public IntPtr attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Security {
    public int length;
    public IntPtr descriptor;
    public bool inherit;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Started {
    public IntPtr process, thread;
    public int processId, threadId;
  }

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateDesktopExW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes, uint heapKilobytes, IntPtr reserved);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, IntPtr attributes);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder into, int size, out int needed);
  const uint WindowStationAllAccess = 0x37F;
  const int ObjectName = 2;
  // A non-interactive station's desktops get a small fraction of an interactive desktop's heap by default,
  // and one desktop here holds every engine a run starts.
  const uint DesktopHeapKilobytes = 20480;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out Started started);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, ref Security security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool WriteFile(IntPtr file, byte[] bytes, uint count, out uint written, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  const uint GenericRead = 0x80000000;
  const uint GenericWrite = 0x40000000;
  const uint FileAppendData = 0x4;
  const uint ShareAll = 0x7;
  const uint OpenExisting = 3;
  const uint OpenAlways = 4;
  const uint ExtendedStartupInfoPresent = 0x00080000;
  const uint CreateUnicodeEnvironment = 0x00000400;
  const int HandleListAttribute = 0x20002;
  const int JobListAttribute = 0x2000D;
  const uint DuplicateSameAccess = 0x2;
  const uint DuplicateCloseSource = 0x1;
  const uint ProcessDuplicateHandle = 0x40;
  const uint Synchronize = 0x00100000;

  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool MoveFileExW(string from, string to, uint flags);
  const uint ReplaceExisting = 0x1;
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFullPathNameW(string name, uint size, StringBuilder full, IntPtr part);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
  static extern SafeFileHandle CreateFileHandle(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  const uint NoAttributes = 0xFFFFFFFF;
  const uint DirectoryAttribute = 0x10;
  const uint ShareRead = 0x1;
  const uint CreateAlways = 2;
  const int MaxPath = 260;
  const int LongestPath = 32767;
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] static extern uint SetErrorMode(uint mode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessAffinityMask(IntPtr process, UIntPtr mask);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  const uint CreateSuspended = 0x4;

  [StructLayout(LayoutKind.Sequential)]
  struct JobLimits {
    public long perProcessUserTime, perJobUserTime;
    public uint flags;
    public UIntPtr minimumWorkingSet, maximumWorkingSet;
    public uint activeProcesses;
    public UIntPtr affinity;
    public uint priorityClass, schedulingClass;
    public ulong reads, writes, others, readBytes, writtenBytes, otherBytes;
    public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr process);
  const int ExtendedLimitInformation = 9;
  const uint KillOnJobClose = 0x2000;
  // Godot 4.8 starts a program other than itself with CREATE_BREAKAWAY_FROM_JOB whenever it has no console,
  // and Windows refuses that unless the job allows it. Such a child would leave the job.
  const uint BreakawayOk = 0x800;
  const uint PriorityClassLimit = 0x20;
  const int ErrorAlreadyExists = 183;
  const string JobNamePrefix = "gdharness-engine-";
  const uint FailCriticalErrors = 0x1;
  const uint NoOpenFileErrorBox = 0x8000;

  delegate bool EachWindow(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(EachWindow each, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] static extern bool LockSetForegroundWindow(uint code);
  const uint LockForeground = 1;
  const uint UnlockForeground = 2;
  const uint TimedOut = 0x102;

  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desktop, EachWindow each, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EachWindow each, IntPtr unused);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder into, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder into, int size);
  const string DialogClass = "#32770";
  const string BoxMarker = "[gdharness] desktop-box ";
  const uint BoxLooks = 2;

`;
