import { currentRunner, runLine } from '../../../src/runner.js';

/** The command a runner is typed as before `gdharness@`, which is the one running this server. */
export function runnerPrefix(): string {
  return runLine(currentRunner(), '0', '').split(' gdharness@')[0] ?? '';
}

/** A class list as Godot writes it: `list=[`, the entries joined by `, `, then `]` and a newline. */
export function godotClassList(
  classes: readonly (readonly [name: string, base: string, path: string])[],
): string {
  const entries = classes.map(
    ([name, base, path]) =>
      `{\n"base": &"${base}",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`,
  );
  return `list=[${entries.join(', ')}]\n`;
}
