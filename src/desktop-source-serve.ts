export const SERVE = `  public static int Main(string[] args) {
    if (args.Length > 1 && args[0] == "--serve") {
      return Serve(int.Parse(args[1]));
    }
    return Serve1(args[0], args[1], args[2], "");
  }

  static int Serve1(string spec, string error, string step, string environment) {
    try {
      Step(step, "reading its spec");
      return RunSpec(spec, environment);
    } catch (Exception e) {
      WriteText(error, e.Message);
      return 1;
    }
  }

  static IntPtr served = IntPtr.Zero;
  static uint servedId = 0;
  static readonly object running = new object();
  static readonly Dictionary<string, IntPtr> processes = new Dictionary<string, IntPtr>();
  static readonly HashSet<string> stopped = new HashSet<string>();

  static string Ending(string id, uint code) {
    lock (running) {
      return "ended " + id + " " + code + (stopped.Remove(id) ? " stopped" : "");
    }
  }
  static readonly object replying = new object();
  [ThreadStatic] static string requestId;

  static void Reply(string line) {
    lock (replying) {
      byte[] bytes = new UTF8Encoding(false).GetBytes(line + "\\n");
      uint written;
      WriteFile(GetStdHandle(-11), bytes, (uint)bytes.Length, out written, IntPtr.Zero);
    }
  }

  static string Decoded(string base64) {
    return Encoding.UTF8.GetString(Convert.FromBase64String(base64));
  }

  static int Serve(int servedPid) {
    servedId = (uint)servedPid;
    served = OpenProcess(ProcessDuplicateHandle, false, servedId);
    if (served == IntPtr.Zero) {
      return 1;
    }
    StreamReader reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    for (string line = Next(reader); line != null; line = Next(reader)) {
      string[] parts = line.Split(' ');
      if (parts[0] == "start" && parts.Length == 6) {
        string id = parts[1];
        string spec = Decoded(parts[2]);
        string error = Decoded(parts[3]);
        string step = Decoded(parts[4]);
        string environment = Decoded(parts[5]);
        Thread start = new Thread(delegate() {
          requestId = id;
          int code = Serve1(spec, error, step, environment);
          Reply(Ending(id, unchecked((uint)code)));
        });
        start.IsBackground = true;
        start.Start();
      } else if (parts[0] == "kill" && parts.Length == 2) {
        lock (running) {
          IntPtr process;
          if (processes.TryGetValue(parts[1], out process)) {
            stopped.Add(parts[1]);
            TerminateProcess(process, 1);
          }
        }
      } else if (parts[0] == "adopt" && parts.Length == 7) {
        string id = parts[1];
        uint pid = uint.Parse(parts[2]);
        long began = long.Parse(parts[3]);
        IntPtr copy = new IntPtr(long.Parse(parts[4]));
        string stopFile = Decoded(parts[5]);
        IntPtr process = OpenTheOne(pid, began, ProcessTerminate | Synchronize);
        if (process != IntPtr.Zero) {
          lock (running) {
            processes[id] = process;
            if (parts[6] == "1") {
              stopped.Add(id);
              TerminateProcess(process, 1);
            }
          }
        }
        Thread adoption = new Thread(delegate() { Adopt(id, pid, process, copy, stopFile); });
        adoption.IsBackground = true;
        adoption.Start();
      } else if (parts[0] == "letgo" && parts.Length == 3) {
        try {
          ReleaseCopyOf(uint.Parse(parts[1]), new IntPtr(long.Parse(parts[2])));
        } finally {
          Reply("heard");
        }
      } else if (parts[0] == "release" && parts.Length == 3) {
        Reply("heard");
        uint pid = uint.Parse(parts[1]);
        long began = long.Parse(parts[2]);
        lock (running) {
          creating++;
        }
        Thread release = new Thread(delegate() {
          try {
            Release(pid, began);
          } finally {
            lock (running) {
              creating--;
              ExitWhenIdle();
            }
          }
        });
        release.IsBackground = true;
        release.Start();
      }
    }
    Leave();
    Thread.Sleep(Timeout.Infinite);
    return 0;
  }

  static void Leave() {
    lock (running) {
      leaving = true;
      foreach (IntPtr job in jobs.Values) {
        TerminateJobObject(job, 1);
      }
      ExitWhenIdle();
    }
  }

  static void ExitWhenIdle() {
    if (leaving && kept == 0 && creating == 0) {
      Environment.Exit(0);
    }
  }

  static bool leaving = false;
  static int kept = 0;
  static int creating = 0;
  static readonly Dictionary<string, IntPtr> jobs = new Dictionary<string, IntPtr>();
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);

  static string Next(StreamReader reader) {
    try {
      return reader.ReadLine();
    } catch (IOException) {
      return null;
    }
  }

  static void Adopt(string id, uint pid, IntPtr process, IntPtr copy, string stopFile) {
    uint code = 1;
    if (process != IntPtr.Zero) {
      bool ended = false;
      while (WaitForSingleObject(process, 100) == TimedOut) {
        if (!ended && stopFile.Length > 0 && FileExists(stopFile)) {
          TerminateProcess(process, 1);
          ended = true;
        }
      }
      GetExitCodeProcess(process, out code);
      lock (running) {
        processes.Remove(id);
      }
    }
    ReleaseCopyOf(pid, copy);
    if (process != IntPtr.Zero) {
      CloseHandle(process);
    }
    Reply(Ending(id, code));
  }

  static void Release(uint pid, long began) {
    IntPtr process = OpenTheOne(pid, began, ProcessTerminate);
    if (process == IntPtr.Zero) {
      return;
    }
    IntPtr job = OpenJobObjectW(JobQuery, false, JobNamePrefix + pid);
    bool member = false;
    if (job != IntPtr.Zero && !IsProcessInJob(process, job, out member)) {
      member = false;
    }
    if (member) {
      CloseCopies(job);
    }
    TerminateProcess(process, 1);
    if (job != IntPtr.Zero) {
      CloseHandle(job);
    }
    CloseHandle(process);
  }

  // A pid is that process's only when it began at the stated time, since Windows hands a pid to a later process.
  static IntPtr OpenTheOne(uint pid, long began, uint access) {
    IntPtr process = OpenProcess(access | ProcessQueryLimited, false, pid);
    if (process == IntPtr.Zero) {
      return process;
    }
    long created, exited, kernel, user;
    if (GetProcessTimes(process, out created, out exited, out kernel, out user) && created == began) {
      return process;
    }
    CloseHandle(process);
    return IntPtr.Zero;
  }

  // A copy of the job left in the served process would keep the job's name taken and fail the start of a later engine given the same pid.
  static void CloseCopies(IntPtr job) {
    IntPtr owner = OpenProcess(ProcessQueryInformation | ProcessDuplicateHandle, false, servedId);
    if (owner == IntPtr.Zero) {
      return;
    }
    IntPtr table = IntPtr.Zero;
    try {
      int size = 1 << 16;
      int status;
      while (true) {
        table = Marshal.AllocHGlobal(size);
        int needed;
        status = NtQueryInformationProcess(owner, ProcessHandleInformation, table, size, out needed);
        if ((status != InfoLengthMismatch && status != BufferTooSmall) || size >= 1 << 26) {
          break;
        }
        Marshal.FreeHGlobal(table);
        table = IntPtr.Zero;
        size = Math.Max(size * 2, needed);
      }
      if (status != 0) {
        return;
      }
      long count = Marshal.ReadIntPtr(table).ToInt64();
      int entry = IntPtr.Size * 3 + 16;
      for (long index = 0; index < count; index++) {
        IntPtr value = Marshal.ReadIntPtr(table, IntPtr.Size * 2 + (int)index * entry);
        IntPtr mine;
        if (!DuplicateHandle(owner, value, GetCurrentProcess(), out mine, 0, false, DuplicateSameAccess)) {
          continue;
        }
        bool same = CompareObjectHandles(mine, job);
        CloseHandle(mine);
        if (same) {
          IntPtr unused;
          DuplicateHandle(owner, value, IntPtr.Zero, out unused, 0, false, DuplicateCloseSource);
        }
      }
    } finally {
      if (table != IntPtr.Zero) {
        Marshal.FreeHGlobal(table);
      }
      CloseHandle(owner);
    }
  }

  static void ReleaseCopy(IntPtr copy) {
    IntPtr unused;
    if (copy != IntPtr.Zero) {
      DuplicateHandle(served, copy, IntPtr.Zero, out unused, 0, false, DuplicateCloseSource);
    }
  }

  static void ReleaseCopyOf(uint pid, IntPtr copy) {
    if (copy == IntPtr.Zero) {
      return;
    }
    IntPtr job = OpenJobObjectW(JobQuery, false, JobNamePrefix + pid);
    if (job == IntPtr.Zero) {
      return;
    }
    IntPtr mine;
    if (DuplicateHandle(served, copy, GetCurrentProcess(), out mine, 0, false, DuplicateSameAccess)) {
      if (CompareObjectHandles(mine, job)) {
        JobLimits none = new JobLimits();
        SetInformationJobObject(mine, ExtendedLimitInformation, ref none, Marshal.SizeOf(typeof(JobLimits)));
        ReleaseCopy(copy);
      }
      CloseHandle(mine);
    }
    CloseHandle(job);
  }

  sealed class Stdio {
    public IntPtr input, output, error;
    public readonly List<IntPtr> opened = new List<IntPtr>();

    public void Close() {
      foreach (IntPtr handle in opened) {
        CloseHandle(handle);
      }
      opened.Clear();
    }

    public IntPtr Open(string target, bool reading, int own) {
      if (target.Length == 0) {
        return GetStdHandle(own);
      }
      Security security = new Security();
      security.length = Marshal.SizeOf(typeof(Security));
      security.inherit = true;
      string path;
      uint access;
      uint disposition;
      if (target == "nul") {
        path = "NUL";
        access = reading ? GenericRead : GenericWrite;
        disposition = OpenExisting;
      } else if (target.StartsWith("pipe:")) {
        char slash = (char)92;
        path = "" + slash + slash + "." + slash + "pipe" + slash + target.Substring(5);
        access = GenericWrite;
        disposition = OpenExisting;
      } else {
        path = target.Substring(5);
        access = FileAppendData;
        disposition = OpenAlways;
      }
      IntPtr handle = CreateFileW(Lengthened(path), access, ShareAll, ref security, disposition, 0, IntPtr.Zero);
      if (handle == new IntPtr(-1)) {
        throw Failure(Marshal.GetLastWin32Error(), "CreateFileW " + path);
      }
      opened.Add(handle);
      return handle;
    }
  }

`;
