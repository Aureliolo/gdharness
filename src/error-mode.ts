/**
 * Lets Windows Error Reporting see an engine crash. Claude Code runs tools under error mode 0x8003,
 * whose SEM_NOGPFAULTERRORBOX bit stops any dump or Application Error event. That bit is cleared
 * before an engine starts. The other two stay, so a missing drive or file opens no box nobody answers.
 * Under Bun this process is cleared and inherited. Elsewhere the desktop helper sets the mode itself.
 */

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
    // Left as it was, and the starts that matter go through the helper instead.
  }
}
