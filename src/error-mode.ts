import process from 'node:process';

const NO_FAULT_ERROR_BOX = 0x2;

let cleared = process.platform !== 'win32';

export async function letWindowsReportCrashes(): Promise<void> {
  if (cleared || !('bun' in process.versions)) {
    return;
  }
  try {
    const { dlopen, FFIType } = await import('bun:ffi');
    const kernel32 = dlopen('kernel32.dll', {
      GetErrorMode: { args: [], returns: FFIType.u32 },
      SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
    });
    try {
      const mode = kernel32.symbols.GetErrorMode();
      kernel32.symbols.SetErrorMode(mode & ~NO_FAULT_ERROR_BOX);
      cleared = true;
    } finally {
      kernel32.close();
    }
  } catch {
    // left as it was
  }
}
