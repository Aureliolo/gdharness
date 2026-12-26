import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { openTheEditor } from '../../src/editor-open.js';
import { noteRestartBegun, restartNotePath } from '../../src/restart-note.js';
import { installAddons } from '../../src/setup.js';
import { sweep } from '../support/sweep.js';

type AddonState = 'none' | 'disabled' | 'ready' | 'other';

interface OpenStep {
  readonly twice: boolean;
  readonly addon: AddonState;
  readonly under: boolean;
}

const openStep: fc.Arbitrary<OpenStep> = fc.record({
  twice: fc.boolean(),
  addon: fc.constantFrom(
    'none' as const,
    'disabled' as const,
    'ready' as const,
    'ready' as const,
    'ready' as const,
    'ready' as const,
    'other' as const,
  ),
  under: fc.boolean(),
});

const ENABLED_PLUGIN =
  'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n';

function setAddonState(project: string, state: AddonState): void {
  rmSync(join(project, 'addons'), { recursive: true, force: true });
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  if (state === 'none') {
    return;
  }
  installAddons(project);
  if (state !== 'disabled') {
    writeFileSync(join(project, 'project.godot'), ENABLED_PLUGIN);
  }
  if (state === 'other') {
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'), 'another\n');
  }
}

function openRefusal(state: AddonState, restarting: boolean): RegExp {
  if (state === 'none' || state === 'disabled') {
    return /addon is not (installed|enabled)/;
  }
  if (state === 'other') {
    return /would be asked nothing but to quit/;
  }
  return restarting ? /restart of this project's editor is under way/ : /^Could not start the editor/;
}

async function openAsked(project: string): Promise<string> {
  const start = { hidden: true, silent: true, until: null };
  const outcome = await openTheEditor(
    { projectPath: project, start },
    join(project, 'no-such-engine'),
    'unused-holder',
  );
  assert.ok('refused' in outcome, `an engine that cannot start opens no editor: ${JSON.stringify(outcome)}`);
  return outcome.refused;
}

async function setRestartNote(project: string, underway: boolean): Promise<void> {
  rmSync(restartNotePath(project), { force: true });
  if (underway) {
    await noteRestartBegun({
      projectPath: project,
      editorPid: null,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: new Date().toISOString(),
      byPid: process.pid,
    });
  }
}

async function opensAreRefusedWithTheirCause(
  project: string,
  step: OpenStep,
  held: { state: AddonState; restarting: boolean },
): Promise<void> {
  const asked = step.twice ? 2 : 1;
  const refusals = await Promise.all(Array.from({ length: asked }, async () => await openAsked(project)));
  for (const refusal of refusals) {
    assert.match(refusal, openRefusal(held.state, held.restarting), JSON.stringify(step));
  }
  assert.equal(
    existsSync(join(project, '.godot', 'gdharness-editor-open')),
    false,
    'no open is left holding its turn',
  );
}

export async function everyOpenIsServedOrRefusedWithItsCause(): Promise<void> {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await everyOpenEnds();
  } finally {
    quiet.mockRestore();
  }
}

async function everyOpenEnds(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(openStep, { maxLength: 4, size: 'max' }), async (steps) => {
      const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-fuzz-open-'));
      try {
        const held = { state: 'none' as AddonState, restarting: false };
        setAddonState(project, held.state);
        for (const step of steps) {
          if (step.addon !== held.state) {
            held.state = step.addon;
            setAddonState(project, held.state);
          }
          if (step.under !== held.restarting) {
            held.restarting = step.under;
            await setRestartNote(project, held.restarting);
          }
          await opensAreRefusedWithTheirCause(project, step, held);
        }
      } finally {
        sweep(project);
      }
    }),
    { numRuns: 6 },
  );
}
