export const WINDOWS = `  static string TextOf(IntPtr window) {
    StringBuilder text = new StringBuilder(4096);
    GetWindowTextW(window, text, text.Capacity);
    return text.ToString();
  }

  static bool HasClass(IntPtr window, string wanted) {
    StringBuilder name = new StringBuilder(32);
    GetClassNameW(window, name, name.Capacity);
    return name.ToString() == wanted;
  }

  // A JSON string. Written without a backslash literal, which this source's template would eat.
  static string Quote(string text) {
    char slash = (char)92;
    char quote = (char)34;
    StringBuilder quoted = new StringBuilder();
    quoted.Append(quote);
    foreach (char c in text) {
      if (c == slash || c == quote) {
        quoted.Append(slash).Append(c);
      } else if (c < ' ') {
        quoted.Append(slash).Append('u').Append(((int)c).ToString("x4"));
      } else {
        quoted.Append(c);
      }
    }
    return quoted.Append(quote).ToString();
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint size, usage, processId;
    public IntPtr heap;
    public uint module, threads, parentProcessId;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exeFile;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  const uint SnapshotProcesses = 0x2;
  const uint SnapshotThreads = 0x4;
  const uint ProcessTerminate = 0x1;
  const uint ProcessQueryLimited = 0x1000;
  const uint ProcessQueryInformation = 0x400;
  const uint ThreadQueryLimited = 0x800;
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernelbase.dll")] static extern bool CompareObjectHandles(IntPtr first, IntPtr second);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int needed);
  const uint JobQuery = 0x4;
  const int ProcessHandleInformation = 51;
  const int InfoLengthMismatch = unchecked((int)0xC0000004);
  const int BufferTooSmall = unchecked((int)0xC0000023);

  [StructLayout(LayoutKind.Sequential)]
  struct ThreadEntry {
    public uint size, usage, threadId, ownerProcessId;
    public int basePriority, deltaPriority;
    public uint flags;
  }
  [DllImport("kernel32.dll")] static extern bool Thread32First(IntPtr snapshot, ref ThreadEntry entry);
  [DllImport("kernel32.dll")] static extern bool Thread32Next(IntPtr snapshot, ref ThreadEntry entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenThread(uint access, bool inherit, uint threadId);
  [DllImport("kernel32.dll")] static extern bool GetThreadTimes(IntPtr thread, out long created, out long exited, out long kernel, out long user);

  static uint FirstThreadOf(uint processId) {
    uint first = 0;
    long earliest = long.MaxValue;
    IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotThreads, 0);
    if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) {
      return 0;
    }
    ThreadEntry entry = new ThreadEntry();
    entry.size = (uint)Marshal.SizeOf(typeof(ThreadEntry));
    for (bool more = Thread32First(snapshot, ref entry); more; more = Thread32Next(snapshot, ref entry)) {
      if (entry.ownerProcessId != processId) {
        continue;
      }
      IntPtr thread = OpenThread(ThreadQueryLimited, false, entry.threadId);
      if (thread == IntPtr.Zero) {
        continue;
      }
      long created, exited, kernel, user;
      if (GetThreadTimes(thread, out created, out exited, out kernel, out user) && created < earliest) {
        earliest = created;
        first = entry.threadId;
      }
      CloseHandle(thread);
    }
    CloseHandle(snapshot);
    return first;
  }

  static long CreatedAt(uint processId) {
    IntPtr handle = OpenProcess(ProcessQueryLimited, false, processId);
    if (handle == IntPtr.Zero) {
      return -1;
    }
    long created, exited, kernel, user;
    bool read = GetProcessTimes(handle, out created, out exited, out kernel, out user);
    CloseHandle(handle);
    return read ? created : -1;
  }

  // A parent is only a parent when it began before its child, since Windows hands a pid to a later process once its owner has gone.
  static Dictionary<uint, ProcessEntry> Processes() {
    Dictionary<uint, ProcessEntry> all = new Dictionary<uint, ProcessEntry>();
    IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
    if (snapshot != IntPtr.Zero && snapshot != new IntPtr(-1)) {
      ProcessEntry entry = new ProcessEntry();
      entry.size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
      for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) {
        all[entry.processId] = entry;
      }
      CloseHandle(snapshot);
    }
    return all;
  }

  static Dictionary<uint, long> FamilyOf(uint root, Dictionary<uint, ProcessEntry> processes) {
    Dictionary<uint, long> family = new Dictionary<uint, long>();
    family[root] = CreatedAt(root);
    bool grew = true;
    while (grew) {
      grew = false;
      foreach (KeyValuePair<uint, ProcessEntry> pair in processes) {
        long parentBegan;
        if (family.ContainsKey(pair.Key) || !family.TryGetValue(pair.Value.parentProcessId, out parentBegan)) {
          continue;
        }
        long began = CreatedAt(pair.Key);
        if (began >= 0 && parentBegan >= 0 && began >= parentBegan) {
          family[pair.Key] = began;
          grew = true;
        }
      }
    }
    return family;
  }

  static bool IsTheEngine(uint owner, uint root, Dictionary<uint, ProcessEntry> processes) {
    ProcessEntry rootEntry;
    ProcessEntry ownerEntry;
    if (owner == root) {
      return true;
    }
    return processes.TryGetValue(root, out rootEntry)
      && processes.TryGetValue(owner, out ownerEntry)
      && ownerEntry.parentProcessId == root
      && rootEntry.exeFile.EndsWith("_console.exe", StringComparison.OrdinalIgnoreCase);
  }

  static string BoxOf(IntPtr desktop, uint processId, out uint boxOwner) {
    string said = null;
    uint found = 0;
    List<IntPtr> dialogs = new List<IntPtr>();
    EnumDesktopWindows(desktop, delegate(IntPtr window, IntPtr unused) {
      if (HasClass(window, DialogClass)) {
        dialogs.Add(window);
      }
      return true;
    }, IntPtr.Zero);
    boxOwner = 0;
    if (dialogs.Count == 0) {
      return null;
    }
    Dictionary<uint, ProcessEntry> processes = Processes();
    Dictionary<uint, long> family = FamilyOf(processId, processes);
    foreach (IntPtr window in dialogs) {
      uint owner;
      uint thread = GetWindowThreadProcessId(window, out owner);
      // Not asked whether it is visible: a window of a non-interactive station never reads as shown.
      if (!family.ContainsKey(owner) || thread != FirstThreadOf(owner)) {
        continue;
      }
      found = owner;
      StringBuilder body = new StringBuilder();
      EnumChildWindows(window, delegate(IntPtr child, IntPtr also) {
        string text = TextOf(child);
        if (text.Length > 0 && HasClass(child, "Static")) {
          body.Append(body.Length > 0 ? " " : "").Append(text);
        }
        return true;
      }, IntPtr.Zero);
      said = BoxMarker + "{" + Quote("title") + ":" + Quote(TextOf(window)) + "," + Quote("text") + ":" + Quote(body.ToString()) + "," + Quote("engine") + ":" + (IsTheEngine(owner, processId, processes) ? "true" : "false") + "}";
      break;
    }
    boxOwner = found;
    return said;
  }

  static void Say(IntPtr output, string line) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(Environment.NewLine + line + Environment.NewLine);
    uint written;
    WriteFile(output, bytes, (uint)bytes.Length, out written, IntPtr.Zero);
  }

  static bool ShowsAWindow(int processId) {
    bool shown = false;
    EnumWindows(delegate(IntPtr window, IntPtr unused) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner == (uint)processId && IsWindowVisible(window)) {
        shown = true;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return shown;
  }

  // Keeps the foreground where it is while the process starts: its own call to take it fails while the
  // foreground is locked, and a program takes the foreground as it shows its window.
  static void HoldTheForeground(Started started) {
    DateTime until = DateTime.UtcNow.AddMinutes(2);
    DateTime? shownAt = null;
    while (DateTime.UtcNow < until) {
      if (WaitForSingleObject(started.process, 100) != TimedOut) {
        return;
      }
      if (shownAt == null && ShowsAWindow(started.processId)) {
        shownAt = DateTime.UtcNow;
      }
      if (shownAt != null && DateTime.UtcNow - shownAt.Value > TimeSpan.FromSeconds(10)) {
        return;
      }
    }
  }

`;
