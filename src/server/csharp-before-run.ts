import { answerJson, type ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { type BuildDiagnostic, buildCsharp, staleAssembly } from '../csharp-build.js';
import { asRecord } from '../records.js';
import type { GodotServer } from '../server.js';

const LISTED = 20;

function located({ file, line, column, code, message }: BuildDiagnostic): string {
  const at = line === undefined ? '' : `(${line},${column ?? 1})`;
  return `${file ?? 'the project'}${at}: ${code}: ${message}`;
}

function buildFailedSaid(errors: readonly BuildDiagnostic[]): string {
  const more = errors.length - LISTED;
  const rest = more > 0 ? `\nand ${more} more, which script_diagnostics on the files lists` : '';
  return `The C# build failed:\n${errors.slice(0, LISTED).map(located).join('\n')}${rest}`;
}

type Built = { readonly failed: string } | { readonly note?: string };

async function builtIfStale(projectPath: string): Promise<Built> {
  const stale = staleAssembly(projectPath);
  if (stale === null) {
    return {};
  }
  const built = await buildCsharp(projectPath, callSignal());
  if (!built.ok) {
    if (built.missing !== true) {
      return { failed: `${built.reason}\n${built.next}.` };
    }
    const loads =
      stale === 'unbuilt'
        ? 'there is no built C# assembly, so its C# scripts do not run'
        : 'the built C# assembly is older than the source, so it runs the C# from before the last change';
    return { note: `Not built: ${loads}. ${built.reason} ${built.next}.` };
  }
  const errors = built.diagnostics.filter((one) => one.severity === 'error');
  return errors.length > 0
    ? { failed: buildFailedSaid(errors) }
    : { note: 'The C# project was built first, since its source had changed.' };
}

function withBuildNote(response: ToolResponse, note: string | undefined): ToolResponse {
  const [first, ...rest] = response.content;
  if (note === undefined || first?.type !== 'text') {
    return response;
  }
  if (response.isError === true) {
    return { ...response, content: [...response.content, { type: 'text', text: note }] };
  }
  const answer = asRecord(JSON.parse(first.text));
  return { ...response, content: [{ type: 'text', text: answerJson({ ...answer, build: note }) }, ...rest] };
}

// The editor builds a C# project before it plays it, and a game started without one loads the old
// assembly.
export async function runAfterCsharpBuild(
  server: GodotServer,
  projectPath: string,
  run: () => Promise<ToolResponse>,
): Promise<ToolResponse> {
  const built = await builtIfStale(projectPath);
  return 'failed' in built
    ? server.createErrorResponse(`Nothing was run. ${built.failed}`, ['Fix the errors and ask again'])
    : withBuildNote(await run(), built.note);
}

// A scene tool needs the built classes only for the C# scripts it meets, so a failed build does not
// refuse the call: it says why the call failed, if it did.
export async function sceneCallAfterCsharpBuild(
  projectPath: string,
  call: () => Promise<ToolResponse>,
): Promise<ToolResponse> {
  const built = await builtIfStale(projectPath);
  const answered = await call();
  if (!('failed' in built)) {
    return withBuildNote(answered, built.note);
  }
  return answered.isError === true
    ? { ...answered, content: [{ type: 'text', text: built.failed }, ...answered.content] }
    : answered;
}
