import { mainCheckoutOf } from '../checkouts.js';
import { Refusal } from '../errors.js';
import { GodotLocator } from '../godot-path.js';
import { recordedEnginePath } from '../harness-recorded.js';
import { type HeadlessEngine, type HeadlessOutcome, runOperation } from '../headless.js';
import { DEBUG_MODE } from '../server-version.js';
import { shippedOperationsScript } from '../setup.js';
import { UsageError } from './arguments.js';

export async function engine(projectPath?: string, flag?: string): Promise<HeadlessEngine> {
  const locator = new GodotLocator();
  if (flag !== undefined) {
    const named = await locator.judge(flag);
    if (!named.ok) {
      throw engineRefusal(GodotLocator.refusal(named, { argument: '--godot' }));
    }
    return headlessAt(named.path);
  }
  const located = await locator.find();
  if (located.ok) {
    return headlessAt(located.path);
  }
  return await engineFromConfig(locator, located, projectPath);
}

function headlessAt(godotPath: string): HeadlessEngine {
  return { godotPath, script: shippedOperationsScript(), debug: DEBUG_MODE };
}

function engineRefusal(refusal: { message: string; advice: readonly string[] }): UsageError {
  return new UsageError(`${refusal.message} ${refusal.advice.join('. ')}.`);
}

async function engineFromConfig(
  locator: GodotLocator,
  located: Extract<Awaited<ReturnType<GodotLocator['find']>>, { ok: false }>,
  projectPath: string | undefined,
): Promise<HeadlessEngine> {
  const recorded =
    located.named === null && projectPath !== undefined ? recordedEnginePath(projectPath) : null;
  if (recorded !== null && projectPath !== undefined) {
    const judged = await locator.judge(recorded);
    if (!judged.ok) {
      throw engineRefusal(GodotLocator.refusal(judged, { config: projectPath }));
    }
    return headlessAt(judged.path);
  }
  const mainCheckout =
    located.named === null && projectPath !== undefined ? mainCheckoutOf(projectPath) : null;
  const theirs = mainCheckout === null ? null : recordedEnginePath(mainCheckout);
  if (mainCheckout === null || theirs === null) {
    throw engineRefusal(GodotLocator.refusal(located));
  }
  const judged = await locator.judge(theirs);
  if (!judged.ok) {
    throw engineRefusal(GodotLocator.refusal(judged, { config: mainCheckout }));
  }
  console.error(
    `engine: ${judged.path}, which the harness config of ${mainCheckout} names. This project is a git worktree of it`,
  );
  return headlessAt(judged.path);
}

export function said(outcome: HeadlessOutcome, what: string): void {
  if (!outcome.ok) {
    throw new Refusal(`${what}: ${outcome.message}`);
  }
  for (const entry of outcome.messages) {
    console.error(`  engine ${entry.severity}: ${entry.text}`);
  }
}

export async function rebuildClassList(godot: HeadlessEngine, projectPath: string): Promise<void> {
  const refreshed = await runOperation(godot, 'refresh_class_cache', {}, projectPath);
  said(refreshed, 'rebuilding the class list');
  if (refreshed.ok) {
    console.log(`class list rebuilt: ${String(refreshed.payload['classes'])} classes`);
  }
}
