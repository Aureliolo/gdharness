export const RUN = `  static readonly object desktops = new object();
  static readonly Dictionary<string, KeyValuePair<string, IntPtr>> madeDesktops = new Dictionary<string, KeyValuePair<string, IntPtr>>();

  static KeyValuePair<string, IntPtr> DesktopOf(string desktop, string stepFile) {
    lock (desktops) {
      KeyValuePair<string, IntPtr> made;
      if (madeDesktops.TryGetValue(desktop, out made)) {
        return made;
      }
      Step(stepFile, "opening the session's own window station");
      IntPtr station = CreateWindowStationW(null, 0, WindowStationAllAccess, IntPtr.Zero);
      if (station == IntPtr.Zero) {
        throw Failure(Marshal.GetLastWin32Error(), "CreateWindowStationW");
      }
      StringBuilder stationName = new StringBuilder(256);
      int needed;
      if (!GetUserObjectInformationW(station, ObjectName, stationName, stationName.Capacity * 2, out needed)) {
        throw Failure(Marshal.GetLastWin32Error(), "GetUserObjectInformationW");
      }
      IntPtr own = GetProcessWindowStation();
      if (!SetProcessWindowStation(station)) {
        throw Failure(Marshal.GetLastWin32Error(), "SetProcessWindowStation");
      }
      IntPtr held;
      int error;
      try {
        Step(stepFile, "creating the " + desktop + " desktop");
        held = CreateDesktopExW(desktop, IntPtr.Zero, IntPtr.Zero, 0, GenericAll, IntPtr.Zero, DesktopHeapKilobytes, IntPtr.Zero);
        error = Marshal.GetLastWin32Error();
      } finally {
        SetProcessWindowStation(own);
      }
      if (held == IntPtr.Zero) {
        throw Failure(error, "CreateDesktopExW " + stationName + "\\\\" + desktop);
      }
      made = new KeyValuePair<string, IntPtr>(stationName + "\\\\" + desktop, held);
      madeDesktops[desktop] = made;
      return made;
    }
  }

  // The exit code is also written whole to exitFile, since Bun hands a parent on Windows only the low byte.
  public static int RunSpec(string specFile) {
    string[] lines = ReadLines(specFile);
    Func<int, string> field = delegate(int index) { return Encoding.UTF8.GetString(Convert.FromBase64String(lines[index])); };
    string affinity = field(7);
    string exitFile = field(8);
    bool endsWithThis = field(9) == "1";
    bool separateErrors = lines.Length > 10 && field(10) == "1";
    string laneFile = lines.Length > 12 ? field(11) : "";
    string lane = lines.Length > 12 ? field(12) : "";
    bool described = lines.Length > 15;
    string environment = lines.Length > 16 ? field(16) : "";
    Stdio io = new Stdio();
    try {
      io.input = io.Open(described ? field(13) : "", true, -10);
      io.output = io.Open(described ? field(14) : "", false, -11);
      string errors = described ? field(15) : "";
      io.error = errors == "same" || (errors.Length == 0 && !separateErrors) ? io.output : io.Open(errors, false, -12);
      return Run(field(0), field(1), field(2), field(3) == "1", field(4), field(5), field(6), affinity.Length == 0 ? 0UL : ulong.Parse(affinity), exitFile, endsWithThis, io, environment, laneFile, lane);
    } finally {
      io.Close();
    }
  }

  // The system leaves the program's name out of a reason that has a place for it (%1), so it is put there.
  static Exception Failure(int code, string what, string program) {
    return new Win32Exception(code, what + ": " + new Win32Exception(code).Message.Replace("%1", program));
  }

  static Exception Failure(int code, string what) {
    return Failure(code, what, "");
  }

  static string ProgramOf(string commandLine) {
    if (commandLine.StartsWith("\\"")) {
      int end = commandLine.IndexOf('"', 1);
      return end < 0 ? commandLine.Substring(1) : commandLine.Substring(1, end - 1);
    }
    int space = commandLine.IndexOf(' ');
    return space < 0 ? commandLine : commandLine.Substring(0, space);
  }

  static void WriteLane(string laneFile, string lane, int processId) {
    string temporary = laneFile + ".tmp";
    WriteText(temporary, "{\\"lane\\": " + lane + ", \\"pid\\": " + processId + "}\\n");
    if (!MoveFileExW(Lengthened(temporary), Lengthened(laneFile), ReplaceExisting)) {
      throw Failure(Marshal.GetLastWin32Error(), "MoveFileExW " + laneFile);
    }
  }

  static void Step(string stepFile, string step) {
    WriteText(stepFile, step);
  }

  // A path of MAX_PATH or more gets the prefix that lifts the limit, since the .NET Framework's file calls read such a path as absent.
  static string Lengthened(string path) {
    StringBuilder full = new StringBuilder(LongestPath);
    uint length = path.Length == 0 ? 0 : GetFullPathNameW(path, (uint)full.Capacity, full, IntPtr.Zero);
    if (length < MaxPath || length >= full.Capacity) {
      return path;
    }
    string whole = full.ToString();
    string slashes = new string((char)92, 2);
    if (whole.StartsWith(slashes + "?" + (char)92) || whole.StartsWith(slashes + "." + (char)92)) {
      return whole;
    }
    if (whole.StartsWith(slashes)) {
      return slashes + "?" + (char)92 + "UNC" + whole.Substring(1);
    }
    return slashes + "?" + (char)92 + whole;
  }

  static bool FileExists(string path) {
    uint attributes = GetFileAttributesW(Lengthened(path));
    return attributes != NoAttributes && (attributes & DirectoryAttribute) == 0;
  }

  static FileStream Opened(string path, uint access, uint disposition) {
    SafeFileHandle handle = CreateFileHandle(Lengthened(path), access, ShareRead, IntPtr.Zero, disposition, 0, IntPtr.Zero);
    if (handle.IsInvalid) {
      throw Failure(Marshal.GetLastWin32Error(), "CreateFileW " + path);
    }
    return new FileStream(handle, access == GenericRead ? FileAccess.Read : FileAccess.Write);
  }

  static void WriteText(string path, string text) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(text);
    using (FileStream file = Opened(path, GenericWrite, CreateAlways)) {
      file.Write(bytes, 0, bytes.Length);
    }
  }

  static string[] ReadLines(string path) {
    List<string> lines = new List<string>();
    using (StreamReader reader = new StreamReader(Opened(path, GenericRead, OpenExisting), Encoding.UTF8)) {
      for (string line = reader.ReadLine(); line != null; line = reader.ReadLine()) {
        lines.Add(line);
      }
    }
    return lines.ToArray();
  }

  // Both jobs nest in whatever job this process is in, which needs Windows 8. Making a process in a job needs Windows 10.
  static int Run(string desktop, string commandLine, string pidFile, bool noActivate, string stopFile, string directory, string stepFile, ulong affinity, string exitFile, bool endsWithThis, Stdio io, string environment, string laneFile, string lane) {
    StartupInfoEx extended = new StartupInfoEx();
    extended.startup.cb = Marshal.SizeOf(typeof(StartupInfoEx));
    IntPtr desktopHandle = IntPtr.Zero;
    if (desktop.Length > 0) {
      KeyValuePair<string, IntPtr> made = DesktopOf(desktop, stepFile);
      desktopHandle = made.Value;
      extended.startup.desktop = made.Key;
    }
    extended.startup.flags = UseStdHandles;
    if (noActivate) {
      extended.startup.flags |= UseShowWindow;
      extended.startup.show = ShowNoActivate;
    }
    extended.startup.input = io.input;
    extended.startup.output = io.output;
    extended.startup.error = io.error;
    Started started = new Started();
    // Set outright rather than cleared, since a Windows PowerShell host was seen reading 0x1 here. Without
    // SEM_NOGPFAULTERRORBOX Windows Error Reporting writes a dump when the target crashes.
    SetErrorMode(FailCriticalErrors | NoOpenFileErrorBox);
    if (noActivate) {
      LockSetForegroundWindow(LockForeground);
    }
    IntPtr birth = IntPtr.Zero;
    IntPtr job = IntPtr.Zero;
    IntPtr copy = IntPtr.Zero;
    bool counted = false;
    bool creatingHeld = false;
    JobLimits limits = new JobLimits();
    try {
    try {
    Step(stepFile, "starting the process");
    birth = CreateJobObjectW(IntPtr.Zero, null);
    limits.flags = KillOnJobClose | PriorityClassLimit | BreakawayOk;
    limits.priorityClass = GetPriorityClass(GetCurrentProcess());
    if (birth == IntPtr.Zero || !SetInformationJobObject(birth, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobLimits)))) {
      throw Failure(Marshal.GetLastWin32Error(), "a job to make the process in");
    }
    // The console is never shown: a process with none gives each console child a new one, which Windows Terminal
    // shows on the desktop in use.
    uint creation = CreateNoWindow | CreateSuspended | ExtendedStartupInfoPresent;
    lock (running) {
      if (leaving && endsWithThis) {
        throw new Win32Exception(0, "the process that started this one has ended");
      }
      creating++;
      creatingHeld = true;
    }
    Create(commandLine, ref creation, directory, environment, io, birth, ref extended, out started);
    lock (running) {
      if (leaving && endsWithThis) {
        throw new Win32Exception(0, "the process that started this one has ended");
      }
      if (requestId != null) {
        processes[requestId] = started.process;
      }
    }
    if (requestId != null) {
      long began, exited, kernel, user;
      GetProcessTimes(started.process, out began, out exited, out kernel, out user);
      Reply("made " + requestId + " " + started.processId + " " + began);
    }
    if (affinity != 0) {
      Step(stepFile, "holding the process to its processors");
      if (!SetProcessAffinityMask(started.process, new UIntPtr(affinity))) {
        throw Failure(Marshal.GetLastWin32Error(), "SetProcessAffinityMask " + affinity);
      }
    }
    Step(stepFile, "putting the process in its job");
    string jobName = JobNamePrefix + started.processId;
    job = CreateJobObjectW(IntPtr.Zero, jobName);
    int made = Marshal.GetLastWin32Error();
    if (job == IntPtr.Zero || made == ErrorAlreadyExists) {
      throw job == IntPtr.Zero
        ? Failure(made, "CreateJobObjectW " + jobName)
        : new Win32Exception(made, "the job " + jobName + " already exists");
    }
    limits.flags = (endsWithThis ? KillOnJobClose : 0u) | PriorityClassLimit | BreakawayOk;
    limits.priorityClass = GetPriorityClass(GetCurrentProcess());
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobLimits)))
        || !AssignProcessToJobObject(job, started.process)) {
      throw Failure(Marshal.GetLastWin32Error(), "a job for the process named " + jobName);
    }
    if (endsWithThis) {
      LetGo(ref birth, "the job the process was made in");
    }
    if (endsWithThis && served != IntPtr.Zero) {
      DuplicateHandle(GetCurrentProcess(), job, served, out copy, 0, false, DuplicateSameAccess);
    }
    lock (running) {
      if (!endsWithThis) {
        kept++;
      } else if (requestId != null) {
        jobs[requestId] = job;
        if (leaving) {
          TerminateJobObject(job, 1);
        }
      }
      creating--;
      creatingHeld = false;
    }
    counted = true;
    if (laneFile.Length > 0) {
      try {
        WriteLane(laneFile, lane, started.processId);
      } catch (Exception) {
        TerminateProcess(started.process, 1);
        throw;
      }
    }
    ResumeThread(started.thread);
    WriteText(pidFile, started.processId.ToString());
    if (birth != IntPtr.Zero) {
      LetGo(ref birth, "the job the process was made in");
    }
    if (requestId != null) {
      Reply("started " + requestId + " " + started.processId + " " + copy.ToInt64());
    }
    if (noActivate) {
      HoldTheForeground(started);
    }
    } finally {
      if (noActivate) {
        LockSetForegroundWindow(UnlockForeground);
      }
    }
    bool stopped = false;
    uint looks = 0;
    uint lastOwner = 0;
    DateTime lookAgain = DateTime.UtcNow;
    while (WaitForSingleObject(started.process, 100) == TimedOut) {
      if (!stopped && stopFile.Length > 0 && FileExists(stopFile)) {
        TerminateProcess(started.process, 1);
        stopped = true;
      }
      if (!stopped && desktopHandle != IntPtr.Zero && DateTime.UtcNow >= lookAgain) {
        lookAgain = DateTime.UtcNow.AddMilliseconds(500);
        uint owner;
        string box = BoxOf(desktopHandle, (uint)started.processId, out owner);
        looks = box == null ? 0 : (owner == lastOwner ? looks + 1 : 1);
        lastOwner = box == null ? 0 : owner;
        if (looks >= BoxLooks) {
          Say(io.output, box);
          looks = 0;
          lastOwner = 0;
          if (owner == (uint)started.processId) {
            TerminateProcess(started.process, 1);
            stopped = true;
          } else {
            IntPtr child = OpenProcess(ProcessTerminate, false, owner);
            if (child != IntPtr.Zero) {
              TerminateProcess(child, 1);
              CloseHandle(child);
            }
          }
        }
      }
    }
    if (endsWithThis) {
      limits.flags = 0;
      SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobLimits)));
    }
    uint code;
    GetExitCodeProcess(started.process, out code);
    if (exitFile.Length > 0) {
      try {
        WriteText(exitFile, code.ToString());
      } catch (IOException) {
      } catch (Win32Exception) {
      }
    }
    return unchecked((int)code);
    } finally {
      lock (running) {
        if (requestId != null) {
          processes.Remove(requestId);
          jobs.Remove(requestId);
        }
      }
      // The job gives up its name before the process is let go: Windows hands the pid to a later process once
      // the last handle is closed, and a start given that pid while the name is taken fails.
      if (job != IntPtr.Zero) {
        CloseHandle(job);
      }
      ReleaseCopy(copy);
      if (birth != IntPtr.Zero) {
        CloseHandle(birth);
      }
      if (started.thread != IntPtr.Zero) {
        CloseHandle(started.thread);
      }
      if (started.process != IntPtr.Zero) {
        CloseHandle(started.process);
      }
      lock (running) {
        if (creatingHeld) {
          creating--;
        }
        if (counted && !endsWithThis) {
          kept--;
        }
        ExitWhenIdle();
      }
    }
  }

  static void LetGo(ref IntPtr job, string what) {
    JobLimits none = new JobLimits();
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref none, Marshal.SizeOf(typeof(JobLimits)))) {
      throw Failure(Marshal.GetLastWin32Error(), "letting go of " + what);
    }
    CloseHandle(job);
    job = IntPtr.Zero;
  }

  static void Create(string commandLine, ref uint creation, string directory, string environment, Stdio io, IntPtr job, ref StartupInfoEx extended, out Started started) {
    List<IntPtr> inherited = new List<IntPtr>();
    foreach (IntPtr handle in new IntPtr[] { io.input, io.output, io.error }) {
      if (handle != IntPtr.Zero && handle != new IntPtr(-1) && !inherited.Contains(handle)) {
        inherited.Add(handle);
      }
    }
    IntPtr attributes = IntPtr.Zero;
    IntPtr table = IntPtr.Zero;
    IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
    IntPtr block = IntPtr.Zero;
    bool ready = false;
    try {
      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      attributes = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attributes, 2, 0, ref size)) {
        throw Failure(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList");
      }
      ready = true;
      Marshal.WriteIntPtr(jobs, job);
      if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(JobListAttribute), jobs, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) {
        throw Failure(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute");
      }
      if (inherited.Count > 0) {
        table = Marshal.AllocHGlobal(IntPtr.Size * inherited.Count);
        for (int index = 0; index < inherited.Count; index++) {
          Marshal.WriteIntPtr(table, index * IntPtr.Size, inherited[index]);
        }
        if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(HandleListAttribute), table, new IntPtr(IntPtr.Size * inherited.Count), IntPtr.Zero, IntPtr.Zero)) {
          throw Failure(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute");
        }
      }
      extended.attributes = attributes;
      if (environment.Length > 0) {
        block = Marshal.StringToHGlobalUni(environment);
        creation |= CreateUnicodeEnvironment;
      }
      if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, inherited.Count > 0, creation, block, directory, ref extended, out started)) {
        throw Failure(Marshal.GetLastWin32Error(), "CreateProcessW " + commandLine, ProgramOf(commandLine));
      }
    } finally {
      if (ready) {
        DeleteProcThreadAttributeList(attributes);
      }
      if (attributes != IntPtr.Zero) {
        Marshal.FreeHGlobal(attributes);
      }
      if (table != IntPtr.Zero) {
        Marshal.FreeHGlobal(table);
      }
      Marshal.FreeHGlobal(jobs);
      if (block != IntPtr.Zero) {
        Marshal.FreeHGlobal(block);
      }
    }
  }
}
`;
