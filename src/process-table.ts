import { tmpdir } from 'node:os';
import { CompiledHelper, HELPER_COMPILE_MS } from './compiled-helper.js';
import { type ChildProcessWithoutNullStreams, spawnHidden } from './spawn.js';
import { askWindows, LineHelper, WindowsAskRefused } from './windows-ask.js';

const SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class GdhProcessTable
{
    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, IntPtr info, int length, out int needed);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int needed);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll")]
    private static extern bool GetExitCodeProcess(IntPtr process, out int code);

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    private const int SystemProcessInformation = 5;
    private const int ProcessCommandLineInformation = 60;
    private const int QueryLimitedInformation = 0x1000;
    private const int Synchronize = 0x100000;
    private const int InfoLengthMismatch = unchecked((int)0xC0000004);
    private const int BufferTooSmall = unchecked((int)0xC0000023);
    private const int BufferOverflow = unchecked((int)0x80000005);
    private const long UnixEpoch = 116444736000000000L;

    private struct Entry
    {
        public string Image;
        public int Pid;
        public int Parent;
        public long Created;
        public long Processor;
    }

    private static readonly Dictionary<int, IntPtr> held = new Dictionary<int, IntPtr>();

    // The offsets of SYSTEM_PROCESS_INFORMATION's fields, which move with the pointer size after
    // ImageName, a UNICODE_STRING.
    private static List<Entry> Snapshot()
    {
        int pidAt = IntPtr.Size == 8 ? 80 : 68;
        int parentAt = IntPtr.Size == 8 ? 88 : 72;
        int length = 1 << 20;
        while (true)
        {
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                int needed;
                int status = NtQuerySystemInformation(SystemProcessInformation, buffer, length, out needed);
                if (status == InfoLengthMismatch)
                {
                    length = Math.Max(length * 2, needed + (1 << 16));
                    continue;
                }
                if (status != 0)
                {
                    throw new InvalidOperationException("NtQuerySystemInformation answered 0x" + status.ToString("X8", CultureInfo.InvariantCulture));
                }
                List<Entry> entries = new List<Entry>();
                long offset = 0;
                while (true)
                {
                    IntPtr at = new IntPtr(buffer.ToInt64() + offset);
                    Entry entry = new Entry();
                    entry.Created = Marshal.ReadInt64(at, 32);
                    entry.Processor = Marshal.ReadInt64(at, 40) + Marshal.ReadInt64(at, 48);
                    int imageBytes = Marshal.ReadInt16(at, 56) & 0xFFFF;
                    IntPtr image = Marshal.ReadIntPtr(at, 56 + IntPtr.Size);
                    entry.Image = imageBytes == 0 || image == IntPtr.Zero ? "" : Marshal.PtrToStringUni(image, imageBytes / 2);
                    entry.Pid = (int)Marshal.ReadIntPtr(at, pidAt).ToInt64();
                    entry.Parent = (int)Marshal.ReadIntPtr(at, parentAt).ToInt64();
                    entries.Add(entry);
                    int next = Marshal.ReadInt32(at, 0);
                    if (next == 0)
                    {
                        return entries;
                    }
                    offset += next;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    // Zero for the few processes the kernel does not date, the idle process and System among them.
    private static string Milliseconds(long created)
    {
        long milliseconds = created > UnixEpoch ? (created - UnixEpoch) / 10000 : 0;
        return milliseconds.ToString(CultureInfo.InvariantCulture);
    }

    private static string Number(int value)
    {
        return value.ToString(CultureInfo.InvariantCulture);
    }

    // The handle is to the listed process only if it started when the listing says, since a number
    // can be handed on between the listing and the open.
    private static IntPtr Open(Entry entry, int access)
    {
        IntPtr handle = OpenProcess(access, false, entry.Pid);
        if (handle == IntPtr.Zero)
        {
            return handle;
        }
        long created;
        long exited;
        long kernel;
        long user;
        if (!GetProcessTimes(handle, out created, out exited, out kernel, out user) || created != entry.Created)
        {
            CloseHandle(handle);
            return IntPtr.Zero;
        }
        return handle;
    }

    // Empty where the process will not be opened, which for another user's process is the usual
    // answer. On one line, so that a line break in it cannot pass for a process; a few system
    // processes carry a NUL in theirs.
    private static string CommandLineOf(IntPtr process)
    {
        int length = 4096;
        for (int tries = 0; tries < 4; tries++)
        {
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                int needed;
                int status = NtQueryInformationProcess(process, ProcessCommandLineInformation, buffer, length, out needed);
                if (status == InfoLengthMismatch || status == BufferTooSmall || status == BufferOverflow)
                {
                    length = Math.Max(needed, length * 2);
                    continue;
                }
                if (status != 0)
                {
                    return "";
                }
                int bytes = Marshal.ReadInt16(buffer, 0) & 0xFFFF;
                IntPtr text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
                if (bytes == 0 || text == IntPtr.Zero)
                {
                    return "";
                }
                return Marshal.PtrToStringUni(text, bytes / 2).Replace('\r', ' ').Replace('\n', ' ').Replace('\0', ' ');
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        return "";
    }

    private static string CommandLineOf(Entry entry)
    {
        IntPtr handle = Open(entry, QueryLimitedInformation);
        if (handle == IntPtr.Zero)
        {
            return "";
        }
        try
        {
            return CommandLineOf(handle);
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    private static HashSet<int> Pids(string listed)
    {
        HashSet<int> pids = new HashSet<int>();
        foreach (string one in listed.Split(','))
        {
            int pid;
            if (int.TryParse(one.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out pid))
            {
                pids.Add(pid);
            }
        }
        return pids;
    }

    public static string Table()
    {
        StringBuilder said = new StringBuilder();
        foreach (Entry entry in Snapshot())
        {
            if (entry.Pid <= 0)
            {
                continue;
            }
            said.Append(Number(entry.Pid)).Append(' ').Append(Number(entry.Parent)).Append(' ')
                .Append(Milliseconds(entry.Created)).Append(' ').Append(CommandLineOf(entry)).Append('\n');
        }
        return said.ToString();
    }

    public static string Starts(string pids)
    {
        HashSet<int> wanted = Pids(pids);
        StringBuilder said = new StringBuilder();
        foreach (Entry entry in Snapshot())
        {
            if (wanted.Contains(entry.Pid) && entry.Created > UnixEpoch)
            {
                said.Append(Number(entry.Pid)).Append(' ').Append(Milliseconds(entry.Created)).Append('\n');
            }
        }
        return said.ToString();
    }

    public static string One(int pid)
    {
        foreach (Entry entry in Snapshot())
        {
            if (entry.Pid == pid)
            {
                return Milliseconds(entry.Created) + "\n" + entry.Image + "\n" + CommandLineOf(entry);
            }
        }
        return "";
    }

    public static string ProcessorSecondsOf(string pids)
    {
        HashSet<int> wanted = new HashSet<int>();
        foreach (string one in pids.Split(','))
        {
            int pid;
            if (int.TryParse(one, NumberStyles.Integer, CultureInfo.InvariantCulture, out pid))
            {
                wanted.Add(pid);
            }
        }
        StringBuilder said = new StringBuilder();
        foreach (Entry entry in Snapshot())
        {
            if (wanted.Contains(entry.Pid))
            {
                said.Append(Number(entry.Pid)).Append(' ')
                    .Append((entry.Processor / 1e7).ToString("R", CultureInfo.InvariantCulture)).Append('\n');
            }
        }
        return said.ToString();
    }

    private const int ProcessVmCounters = 3;

    private static Dictionary<int, Entry> treeByPid;
    private static Dictionary<int, List<Entry>> treeChildren;
    private static HashSet<int> treeMissing = new HashSet<int>();
    private static int treeTakenAt;
    private const int TreeMs = 10000;

    private static void TakeTree()
    {
        List<Entry> entries = Snapshot();
        Dictionary<int, Entry> byPid = new Dictionary<int, Entry>();
        Dictionary<int, List<Entry>> children = new Dictionary<int, List<Entry>>();
        foreach (Entry entry in entries)
        {
            byPid[entry.Pid] = entry;
        }
        foreach (Entry entry in entries)
        {
            Entry parent;
            if (entry.Pid <= 0 || !byPid.TryGetValue(entry.Parent, out parent) || entry.Created < parent.Created)
            {
                continue;
            }
            List<Entry> siblings;
            if (!children.TryGetValue(entry.Parent, out siblings))
            {
                siblings = new List<Entry>();
                children[entry.Parent] = siblings;
            }
            siblings.Add(entry);
        }
        treeByPid = byPid;
        treeChildren = children;
        treeMissing = new HashSet<int>();
        treeTakenAt = Environment.TickCount;
    }

    private static long CommittedBy(Entry entry, out long processor)
    {
        processor = -1;
        IntPtr handle = Open(entry, QueryLimitedInformation);
        if (handle == IntPtr.Zero)
        {
            return -1;
        }
        int size = 11 * IntPtr.Size;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            int needed;
            long exited;
            long created;
            long kernel;
            long user;
            if (NtQueryInformationProcess(handle, ProcessVmCounters, buffer, size, out needed) != 0)
            {
                return -1;
            }
            if (GetProcessTimes(handle, out created, out exited, out kernel, out user))
            {
                if (exited != 0)
                {
                    return -1;
                }
                processor = kernel + user;
            }
            return Marshal.ReadIntPtr(buffer, 9 * IntPtr.Size).ToInt64();
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            CloseHandle(handle);
        }
    }

    public static string HeldBy(string pids)
    {
        HashSet<int> wanted = Pids(pids);
        int age = unchecked(Environment.TickCount - treeTakenAt);
        bool unknown = false;
        if (treeByPid != null)
        {
            foreach (int pid in wanted)
            {
                unknown = unknown || (!treeByPid.ContainsKey(pid) && !treeMissing.Contains(pid));
            }
        }
        if (treeByPid == null || age > TreeMs || unknown)
        {
            TakeTree();
        }
        StringBuilder said = new StringBuilder();
        foreach (int pid in wanted)
        {
            Entry root;
            if (!treeByPid.TryGetValue(pid, out root))
            {
                treeMissing.Add(pid);
                continue;
            }
            long processor;
            long bytes = CommittedBy(root, out processor);
            if (bytes < 0)
            {
                continue;
            }
            List<string> below = new List<string>();
            HashSet<int> seen = new HashSet<int>();
            seen.Add(pid);
            Queue<int> queue = new Queue<int>();
            queue.Enqueue(pid);
            while (queue.Count > 0)
            {
                List<Entry> next;
                if (!treeChildren.TryGetValue(queue.Dequeue(), out next))
                {
                    continue;
                }
                foreach (Entry child in next)
                {
                    if (!seen.Add(child.Pid))
                    {
                        continue;
                    }
                    long unused;
                    long held = CommittedBy(child, out unused);
                    if (held < 0)
                    {
                        continue;
                    }
                    bytes += held;
                    below.Add(Number(child.Pid));
                    queue.Enqueue(child.Pid);
                }
            }
            said.Append(Number(pid)).Append(' ').Append(bytes.ToString(CultureInfo.InvariantCulture)).Append(' ')
                .Append(processor < 0 ? "-" : (processor / 1e7).ToString("R", CultureInfo.InvariantCulture)).Append(' ')
                .Append(string.Join(",", below.ToArray())).Append('\n');
        }
        return said.ToString();
    }

    public static string CommitLeft()
    {
        MemoryStatus status = new MemoryStatus();
        status.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!GlobalMemoryStatusEx(ref status))
        {
            throw new InvalidOperationException("GlobalMemoryStatusEx failed with " + Number(Marshal.GetLastWin32Error()));
        }
        return status.AvailPageFile.ToString(CultureInfo.InvariantCulture);
    }

    public static string HoldChildren(int parent)
    {
        StringBuilder said = new StringBuilder();
        foreach (Entry entry in Snapshot())
        {
            if (entry.Parent != parent || entry.Pid <= 0 || entry.Created <= UnixEpoch || held.ContainsKey(entry.Pid))
            {
                continue;
            }
            IntPtr handle = Open(entry, QueryLimitedInformation | Synchronize);
            if (handle == IntPtr.Zero)
            {
                continue;
            }
            held[entry.Pid] = handle;
            said.Append(Number(entry.Pid)).Append(' ').Append(Milliseconds(entry.Created)).Append(' ')
                .Append(CommandLineOf(handle)).Append('\n');
        }
        return said.ToString();
    }

    public static string ExitTimeOf(int pid, long notBeforeMs)
    {
        IntPtr handle = OpenProcess(QueryLimitedInformation | Synchronize, false, pid);
        if (handle == IntPtr.Zero)
        {
            return "";
        }
        long created;
        long exited;
        long kernel;
        long user;
        if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)
            || created <= UnixEpoch || (created - UnixEpoch) / 10000 < notBeforeMs)
        {
            CloseHandle(handle);
            return "";
        }
        WaitForSingleObject(handle, 0xFFFFFFFF);
        string said = GetProcessTimes(handle, out created, out exited, out kernel, out user) ? Milliseconds(exited) : "";
        CloseHandle(handle);
        return said;
    }

    private static string Said(string call)
    {
        int open = call.IndexOf('(');
        string name = call.Substring(0, open);
        string[] given = call.Substring(open + 1, call.Length - open - 2).Split(new char[] { '\'' }, StringSplitOptions.RemoveEmptyEntries);
        string listed = given.Length > 0 ? given[0] : "";
        switch (name)
        {
            case "Table": return Table();
            case "Starts": return Starts(listed);
            case "One": return One(int.Parse(listed, CultureInfo.InvariantCulture));
            case "HeldBy": return HeldBy(listed);
            case "ProcessorSecondsOf": return ProcessorSecondsOf(listed);
            case "CommitLeft": return CommitLeft();
            case "HoldChildren": return HoldChildren(int.Parse(listed, CultureInfo.InvariantCulture));
            case "WaitFor": return WaitFor(int.Parse(listed, CultureInfo.InvariantCulture));
            case "ExitTimeOf":
                string[] two = listed.Split(',');
                return ExitTimeOf(int.Parse(two[0], CultureInfo.InvariantCulture), long.Parse(two[1], CultureInfo.InvariantCulture));
            default: throw new InvalidOperationException("no question is called " + name);
        }
    }

    private static void Reply(Stream output, string line)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
        output.Write(bytes, 0, bytes.Length);
        output.Flush();
    }

    // Each line in is a number and a call in base64, each line out the number, OK or ERR, and the
    // answer in base64, as windows-ask.ts reads it. The first line says the program runs at all.
    public static void Main()
    {
        StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        Stream output = Console.OpenStandardOutput();
        Reply(output, "0 READY");
        for (string line = input.ReadLine(); line != null; line = input.ReadLine())
        {
            string[] parts = line.Split(' ');
            string tag = "OK";
            string said;
            try
            {
                said = Said(Encoding.UTF8.GetString(Convert.FromBase64String(parts[1])));
            }
            catch (Exception e)
            {
                tag = "ERR";
                said = e.Message;
            }
            Reply(output, parts[0] + " " + tag + " " + Convert.ToBase64String(new UTF8Encoding(false).GetBytes(said)));
        }
    }

    public static string WaitFor(int pid)
    {
        IntPtr handle;
        if (!held.TryGetValue(pid, out handle))
        {
            return "";
        }
        WaitForSingleObject(handle, 0xFFFFFFFF);
        int code;
        return GetExitCodeProcess(handle, out code) ? "exit " + Number(code) : "";
    }
}
`;

const TABLE = new CompiledHelper('process table', 'gdharness-processes', SOURCE, { cached: true });

const PROGRAM = new CompiledHelper('process helper', 'gdharness-processes', SOURCE, {
  program: true,
  cached: true,
});

const PROGRAM_IDLE = { ms: 5000 };

export class ProcessTableUnbuilt extends Error {}

export function processHelperAssembly(directory = tmpdir()): string {
  return PROGRAM.assembly(directory);
}

export function ensureProcessTable(wait = true): Promise<string | null> {
  return PROGRAM.ensure(tmpdir(), HELPER_COMPILE_MS, wait);
}

// A program that could not be compiled or was refused is not tried again by this process.
let refused = false;

async function tableProgram(): Promise<string | null> {
  if (process.platform !== 'win32' || refused) {
    return null;
  }
  refused = (await ensureProcessTable()) !== null;
  return refused ? null : PROGRAM.assembly();
}

function startProgram(): ChildProcessWithoutNullStreams {
  return spawnHidden(PROGRAM.assembly(), [], { cwd: tmpdir() });
}

const program = new LineHelper('the process helper', startProgram, PROGRAM_IDLE);

export interface TableSession {
  ask(call: string): Promise<string | null>;
  end(): void;
  kill(): void;
}

// A program of its own for calls that block until a process ends, and for what it holds between them.
export async function tableSession(): Promise<TableSession | null> {
  if ((await tableProgram()) === null) {
    return null;
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = startProgram();
  } catch {
    refused = true;
    return null;
  }
  let buffered = '';
  let waiting: ((line: string | null) => void) | null = null;
  const lines: string[] = [];
  let closed = false;
  const heard = (): Promise<string | null> =>
    new Promise((resolve) => {
      const line = lines.shift();
      if (line !== undefined || closed) {
        resolve(line ?? null);
      } else {
        waiting = resolve;
      }
    });
  const wake = (): void => {
    const take = waiting;
    if (take !== null) {
      waiting = null;
      take(lines.shift() ?? null);
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
      lines.push(buffered.slice(0, end).trim());
      buffered = buffered.slice(end + 1);
      wake();
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => {
    // Its exit answers the call.
  });
  const gone = (): void => {
    closed = true;
    wake();
  };
  child.once('close', gone);
  child.once('error', gone);
  if ((await heard()) === null) {
    refused = true;
    return null;
  }
  return {
    async ask(call) {
      child.stdin.write(`1 ${Buffer.from(call, 'utf8').toString('base64')}\n`);
      const [, tag, body] = (await heard())?.split(' ') ?? [];
      return tag === 'OK' ? Buffer.from(body ?? '', 'base64').toString('utf8') : null;
    },
    end() {
      child.stdin.end();
    },
    kill() {
      child.kill();
    },
  };
}

export async function loadingTheTable(): Promise<string> {
  const failed = await TABLE.ensure(tmpdir(), HELPER_COMPILE_MS);
  if (failed !== null) {
    throw new ProcessTableUnbuilt(failed);
  }
  return `$null = [Reflection.Assembly]::LoadFrom('${TABLE.assembly().replaceAll("'", "''")}')`;
}

export async function askProcessTable(call: string, withinMs: number): Promise<string> {
  if ((await tableProgram()) !== null) {
    try {
      return await program.ask(call, withinMs);
    } catch (error) {
      if (!(error instanceof WindowsAskRefused)) {
        throw error;
      }
      refused = true;
    }
  }
  return await askWindows(`${await loadingTheTable()}; [GdhProcessTable]::${call}`, withinMs);
}
