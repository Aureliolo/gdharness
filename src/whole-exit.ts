
import type { Pointer } from 'bun:ffi';
import process from 'node:process';
import { type ChildProcess, RelayedChild } from './spawn.js';

export type WholeExit = (told: number | null) => number | null;

const QUERY_LIMITED_INFORMATION = 0x1000;

interface Kernel {
  readonly open: (pid: number) => Pointer | null;
  readonly codeOf: (handle: Pointer) => number | null;
  readonly close: (handle: Pointer) => void;
}

let kernel: Kernel | null = null;

export async function prepareWholeExits(): Promise<void> {
  if (kernel !== null || process.platform !== 'win32' || !('bun' in process.versions)) {
    return;
  }
  try {
    const { dlopen, FFIType, ptr } = await import('bun:ffi');
    const kernel32 = dlopen('kernel32.dll', {
      OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
      GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
    });
    const { OpenProcess, GetExitCodeProcess, CloseHandle } = kernel32.symbols;
    kernel = {
      open: (pid) => {
        const handle = OpenProcess(QUERY_LIMITED_INFORMATION, false, pid);
        // Bun types a returned pointer as a bigint as well, which it is only when asked for one.
        return typeof handle === 'bigint' ? null : handle;
      },
      codeOf: (handle) => {
        const code = new Uint32Array(1);
        return GetExitCodeProcess(handle, ptr(code)) ? (code[0] ?? null) : null;
      },
      close: (handle) => {
        CloseHandle(handle);
      },
    };
  } catch {
    // Nothing to load.
  }
}

export function holdChildExit(child: ChildProcess): WholeExit {
  return holdExit(child instanceof RelayedChild ? undefined : child.pid);
}

export function holdExit(pid: number | undefined): WholeExit {
  const held = kernel;
  const handle = held === null || pid === undefined ? null : held.open(pid);
  if (held === null || handle === null) {
    return (told) => told;
  }
  let open = true;
  return (told) => {
    if (!open) {
      return told;
    }
    open = false;
    const whole = held.codeOf(handle);
    held.close(handle);
    return told === null || whole === null || (whole & 0xff) !== (told & 0xff) ? told : whole;
  };
}
