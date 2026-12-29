import { asParams } from '../tool-args.js';

export function compileFaults(path: string, errors: readonly unknown[]): string {
  const lines = errors.map((error) => {
    const { line, message } = asParams(error);
    return typeof line === 'number' && line > 0
      ? `  line ${String(line)}: ${String(message)}`
      : `  ${String(message)}`;
  });
  return [`${path} does not compile:`, ...lines].join('\n');
}
