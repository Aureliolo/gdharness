import { join } from 'node:path';
import type { OperationsRig } from '../support/engine/rig.js';
import { runOperation } from '../support/engine/scripts.js';
import { asArray, get } from '../support/json.js';
import {
  checksClassInfo,
  checksInheritance,
  checksProjectDiagnostics,
  checksTheClassCache,
} from './diagnostics-and-classes.js';
import { checksExportPresets, checksImportOptions } from './import-options-and-export-presets.js';
import {
  checksAudioBuses,
  checksAudioBusRefusals,
  checksInputActions,
  checksPlugins,
} from './plugins-input-and-audio.js';
import {
  checksAutoloads,
  checksProjectSettingOrder,
  checksProjectSettings,
} from './project-settings-writes.js';
import {
  checksRefusedScriptAdditions,
  checksScriptCreation,
  checksScriptLineEdits,
  checksScriptModifications,
} from './script-writes.js';

export function testOperations(godotPath: string, projectDir: string): void {
  const rig: OperationsRig = {
    godotPath,
    projectDir,
    projectFile: join(projectDir, 'project.godot'),
    operation: (name, params) => runOperation(godotPath, projectDir, name, params),
    named: (entries, name) => asArray(entries).find((entry) => get(entry, 'name') === name),
  };
  const heroUid = checksScriptCreation(rig);
  checksRefusedScriptAdditions(rig);
  checksScriptModifications(rig);
  checksScriptLineEdits(rig);
  checksProjectSettings(rig);
  checksProjectSettingOrder(rig);
  checksAutoloads(rig);
  checksImportOptions(rig);
  checksExportPresets(rig);
  checksProjectDiagnostics(rig);
  checksTheClassCache(rig, heroUid);
  checksPlugins(rig);
  checksInputActions(rig);
  checksAudioBuses(rig);
  checksAudioBusRefusals(rig);
  checksClassInfo(rig);
  checksInheritance(rig);
}
