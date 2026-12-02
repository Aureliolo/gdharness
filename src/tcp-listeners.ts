/**
 * The process listening on a TCP port, read from Windows' TCP table via GetExtendedTcpTable.
 * Windows 11 preview builds give some listening sockets state 0, which netstat and
 * Get-NetTCPConnection hide or blank, so a row with state 0 and no remote end counts as a listener.
 * Needs bun:ffi: under Node this answers nothing and netstat is asked instead.
 */

import process from 'node:process';

const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_ALL = 5;
const NO_ERROR = 0;
const LISTENING = 2;
const NO_STATE = 0;

interface Row {
  readonly state: number;
  readonly localPort: number;
  readonly remotePort: number;
  readonly pid: number;
}

function portOf(stored: number): number {
  return ((stored & 0xff) << 8) | ((stored >>> 8) & 0xff);
}

export function rowsOf(
  table: Uint32Array,
  width: number,
  at: {
    readonly state: number;
    readonly localPort: number;
    readonly remotePort: number;
    readonly pid: number;
  },
): Row[] {
  const count = table[0] ?? 0;
  const rows: Row[] = [];
  for (let row = 0; row < count && 1 + (row + 1) * width <= table.length; row += 1) {
    const base = 1 + row * width;
    rows.push({
      state: table[base + at.state] ?? 0,
      localPort: portOf(table[base + at.localPort] ?? 0),
      remotePort: portOf(table[base + at.remotePort] ?? 0),
      pid: table[base + at.pid] ?? 0,
    });
  }
  return rows;
}

/**
 * The pid listening on [param port] among [param rows]. Null when the listening rows name more than
 * one process, since a row carries no address to tell two listeners apart.
 */
export function listenerAmong(rows: readonly Row[], port: number): number | null {
  const onPort = rows.filter((row) => row.localPort === port);
  const listening = onPort.filter((row) => row.state === LISTENING);
  const holders = new Set(
    (listening.length > 0
      ? listening
      : onPort.filter((row) => row.state === NO_STATE && row.remotePort === 0)
    ).map((row) => row.pid),
  );
  const [only] = holders;
  return holders.size === 1 ? (only ?? null) : null;
}

export const LAYOUTS = [
  { family: AF_INET, width: 6, at: { state: 0, localPort: 2, remotePort: 4, pid: 5 } },
  { family: AF_INET6, width: 14, at: { state: 12, localPort: 5, remotePort: 11, pid: 13 } },
] as const;

export async function tableListener(port: number): Promise<number | null> {
  if (process.platform !== 'win32' || !('bun' in process.versions)) {
    return null;
  }
  try {
    const { dlopen, FFIType, ptr } = await import('bun:ffi');
    const iphlpapi = dlopen('iphlpapi.dll', {
      GetExtendedTcpTable: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.bool, FFIType.u32, FFIType.u32, FFIType.u32],
        returns: FFIType.u32,
      },
    });
    try {
      const rows: Row[] = [];
      for (const { family, width, at } of LAYOUTS) {
        const size = new Uint32Array(1);
        iphlpapi.symbols.GetExtendedTcpTable(null, ptr(size), false, family, TCP_TABLE_OWNER_PID_ALL, 0);
        // Room for connections opened between asking the size and reading the table.
        const table = new Uint32Array(Math.ceil((size[0] ?? 0) / 4) + width * 64);
        size[0] = table.byteLength;
        const read = iphlpapi.symbols.GetExtendedTcpTable(
          ptr(table),
          ptr(size),
          false,
          family,
          TCP_TABLE_OWNER_PID_ALL,
          0,
        );
        if (read === NO_ERROR) {
          rows.push(...rowsOf(table, width, at));
        }
      }
      return listenerAmong(rows, port);
    } finally {
      iphlpapi.close();
    }
  } catch {
    return null;
  }
}
