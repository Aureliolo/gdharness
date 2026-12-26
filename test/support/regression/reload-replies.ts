export function reloadsNamed(args: Record<string, unknown>): string[] {
  const listed = args['scriptPaths'];
  return Array.isArray(listed) ? listed.map(String) : [String(args['scriptPath'])];
}

export function reloadsAnswered(
  args: Record<string, unknown>,
  answers: Record<string, unknown>[],
): Record<string, unknown> {
  return Array.isArray(args['scriptPaths']) ? { ok: true, reloads: answers } : (answers[0] ?? {});
}
