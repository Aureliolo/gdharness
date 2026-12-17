import { copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CompiledHelper } from '../../src/compiled-helper.js';

export const BOX_GAME_RAN_ON = 'the game ran on';

export const BOX_GAME_TITLE = 'Fehler bei der Türöffnung';
export const BOX_GAME_TEXT = 'Grafiktreiber fehlt: Größe 日本語';

const SOURCE = `using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class BoxGame {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int MessageBoxW(IntPtr window, string text, string title, uint kind);
  const uint TaskModal = 0x2000;

  static void Box() {
    MessageBoxW(IntPtr.Zero, "Hello from the game", "Game alert", TaskModal);
  }

  static Process Second() {
    ProcessStartInfo info = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "main");
    info.${['UseShell', 'Execute'].join('')} = false;
    info.CreateNoWindow = true;
    Process second = new Process();
    second.StartInfo = info;
    second.Start();
    return second;
  }

  public static int Main(string[] args) {
    string where = args.Length > 0 ? args[0] : "main";
    if (where == "main") {
      Box();
      return 0;
    }
    if (where == "text") {
      MessageBoxW(IntPtr.Zero, "${escaped(BOX_GAME_TEXT)}", "${escaped(BOX_GAME_TITLE)}", TaskModal);
      return 0;
    }
    if (where == "wrapper") {
      Process engine = Second();
      engine.WaitForExit();
      return engine.ExitCode;
    }
    if (where == "worker") {
      Thread worker = new Thread(Box);
      worker.IsBackground = true;
      worker.Start();
    }
    if (where == "child") {
      Second();
    }
    Thread.Sleep(5000);
    Console.WriteLine("${BOX_GAME_RAN_ON}");
    return 0;
  }
}
`;

function escaped(text: string): string {
  let written = '';
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    written += code < 0x80 ? text.charAt(at) : `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return written;
}

const GAME = new CompiledHelper('box game stand-in', 'gdharness-box-game', SOURCE, { program: true });

export async function boxGame(): Promise<string> {
  const failed = await GAME.ensure();
  if (failed !== null) {
    throw new Error(failed);
  }
  return GAME.assembly(tmpdir());
}

export async function boxGameConsole(): Promise<string> {
  const program = await boxGame();
  const wrapper = program.replace(/\.exe$/, '_console.exe');
  copyFileSync(program, wrapper);
  return wrapper;
}
