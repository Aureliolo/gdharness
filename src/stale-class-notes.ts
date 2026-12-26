import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UnloadedType } from './class-cache.js';
import type { Contradicted } from './missing-members.js';

export function staleAnalysisNote(
  contradicted: readonly Contradicted[],
  dependsOn: readonly string[],
): string {
  if (contradicted.length === 0) {
    return '';
  }
  const types = new Set(contradicted.map((one) => one.type));
  const onInstances = contradicted.filter((one) => one.kind === 'method' || one.kind === 'property');
  const onTheClass = contradicted.filter(
    (one) => one.kind === 'member' || one.kind === 'static method' || one.kind === 'enum member',
  );
  return [
    `The editor is reporting against an older copy of ${types.size === 1 ? 'a type' : 'some types'} ` +
      'named under contradictedByTheFile. Each member listed is declared in the script under its ' +
      'declaredIn, the class itself or a project class it extends, so those diagnostics are wrong ' +
      'however the code is written.',
    instanceRemedy(onInstances, dependsOn, onTheClass.length > 0),
    classRemedy(onTheClass),
  ]
    .filter((part) => part !== '')
    .join(' ');
}

function written(one: Contradicted): string {
  return [one.type, ...(one.enum === undefined ? [] : [one.enum]), one.member].join('.');
}

function declaringScripts(entries: readonly Contradicted[]): string[] {
  return [...new Set(entries.map((one) => one.declaredIn))].toSorted();
}

function instanceRemedy(
  entries: readonly Contradicted[],
  dependsOn: readonly string[],
  besideOthers: boolean,
): string {
  if (entries.length === 0) {
    return '';
  }
  const declaring = declaringScripts(entries);
  const lever =
    dependsOn.length === 0
      ? ', and the named types depend on no other global class, so that lever is not available here. ' +
        'That is the common case rather than the awkward one: an edit near a type that depends on ' +
        'something refreshes it before the fault is noticed, which is why a type with no ' +
        'dependencies is where this turns up'
      : `, so changing ${[...dependsOn].toSorted().join(' or ')} and then rescanning is worth a try`;
  return (
    `${besideOthers ? `For ${entries.map(written).join(', ')}, run` : 'Run'} editor_rescan first: ` +
    'it costs about half a second, and it has cleared this in every reproduction measured since the ' +
    'scan timing was fixed: both in one project, the scan returning in 243ms and 275ms, and one in ' +
    'another where the same call also rebuilt the copy. ' +
    'The fault behind it is that a script the editor has loaded keeps the copy it built, and nothing ' +
    `rebuilds that copy when the file changes. ${
      declaring.length === 1
        ? `editor_rescan with reloadScript set to ${declaring[0]} recompiles that copy`
        : `editor_rescan with reloadScript set to ${JSON.stringify(declaring)} recompiles those copies`
    } from the file into the same ` +
    'object and answers with what that added under methodsAdded and constantsAdded. Read that and the ' +
    'next diagnostics as two readings, because they are of two things: measured in one window on ' +
    'one editor, the analyser resolved a call to a newly added method while the built copy of that ' +
    'same script did not have it. So the reload is worth doing and is not what clears these. The ' +
    'scan is. The other lever measured is that a held type is refreshed when something it ' +
    `depends on changes rather than when it changes itself${lever}. editor_launch restart has always ` +
    'worked and costs a window. project_import refresh_classes does not, and answers added: [] while ' +
    'this is happening.'
  );
}

function classRemedy(entries: readonly Contradicted[]): string {
  if (entries.length === 0) {
    return '';
  }
  const declaring = declaringScripts(entries);
  const reload =
    declaring.length === 1
      ? `editor_rescan with reloadScript set to ${declaring[0]}`
      : `editor_rescan with reloadScript set to ${JSON.stringify(declaring)}`;
  return (
    `For ${entries.map(written).join(', ')}, run ${reload} first. In the one project ` +
    'that has reproduced a stale enum member, three times, the reload cleared it at once each time, ' +
    'and the one plain editor_rescan tried left the diagnostic standing.'
  );
}

export interface NotReloaded {
  readonly scriptPath: string;
  readonly problem: string;
  readonly tool?: true;
}

export function notReloadedNote(broughtIn: readonly string[], notReloaded: readonly NotReloaded[]): string {
  const tried = notReloaded.filter((one) => one.tool !== true).map((one) => one.scriptPath);
  const tools = notReloaded.filter((one) => one.tool === true).map((one) => one.scriptPath);
  const all = [...tried, ...tools];
  const remedies: string[] = [];
  if (tried.length > 0) {
    remedies.push(
      `For ${tried.join(', ')}: editor_rescan with reloadScript on ${tried.length === 1 ? 'it' : 'each'}, or editor_launch restart.`,
    );
  }
  if (tools.length > 0) {
    remedies.push(
      `For ${tools.join(', ')}, ${tools.length === 1 ? 'a @tool script' : '@tool scripts'}, which ${tools.length === 1 ? 'runs' : 'run'} inside the editor and ${tools.length === 1 ? 'is' : 'are'} not reloaded from inside a call: editor_launch restart.`,
    );
  }
  return `The scan brought in ${broughtIn.join(', ')}, and ${all.join(', ')} ${all.length === 1 ? 'names one of them and' : 'name them and'} could not be reloaded, so the editor still holds the copy it compiled before and reports what that copy has to the language server. dependentsNotReloaded says what each failed on. ${remedies.join(' ')}`;
}

export interface FailedReload {
  readonly script: string;
  readonly code: number;
  readonly codeName: string;
  readonly heldBefore: readonly string[];
  readonly heldAfter: readonly string[];
  readonly constantsBefore: readonly string[];
  readonly constantsAfter: readonly string[];
  readonly names: readonly string[];
  readonly restored: boolean;
  readonly restoredAs: string;
  readonly builtOn?: string;
  readonly builtOnUnchecked?: boolean;
}

export interface ReloadedFirst {
  readonly scriptPath: string;
  readonly reloadedFor: string;
  readonly methodsAdded?: readonly string[];
  readonly constantsAdded?: readonly string[];
}

export function reloadDifference(reloaded: {
  readonly methods?: readonly string[];
  readonly heldBefore?: readonly string[];
  readonly constants?: readonly string[];
  readonly heldConstantsBefore?: readonly string[];
}): Record<string, unknown> {
  const between = (
    before: readonly string[] | undefined,
    after: readonly string[] | undefined,
  ): { added: string[]; removed: string[] } | null => {
    if (before === undefined || after === undefined) {
      return null;
    }
    const was = new Set(before);
    const is = new Set(after);
    return { added: after.filter((name) => !was.has(name)), removed: before.filter((name) => !is.has(name)) };
  };
  const methods = between(reloaded.heldBefore, reloaded.methods);
  const constants = between(reloaded.heldConstantsBefore, reloaded.constants);
  return {
    ...(reloaded.methods === undefined ? {} : { methodsHeld: reloaded.methods.length }),
    ...(methods === null ? {} : { methodsAdded: methods.added, methodsRemoved: methods.removed }),
    ...(reloaded.constants === undefined ? {} : { constantsHeld: reloaded.constants.length }),
    ...(constants === null ? {} : { constantsAdded: constants.added, constantsRemoved: constants.removed }),
  };
}

export function failedReloadNote(failed: FailedReload): string {
  const missing = (before: readonly string[], after: readonly string[]): string[] =>
    before.filter((name) => !after.includes(name));
  const lost = [
    ...missing(failed.heldBefore, failed.heldAfter),
    ...missing(failed.constantsBefore, failed.constantsAfter),
  ];
  const unchanged =
    lost.length === 0 &&
    missing(failed.heldAfter, failed.heldBefore).length === 0 &&
    missing(failed.constantsAfter, failed.constantsBefore).length === 0;
  const answered =
    failed.codeName === '' ? `error ${failed.code}` : `error ${failed.code}, ${failed.codeName}`;
  const unusable =
    'A failed compile leaves the copy the editor holds unusable, measured on 4.7.2: the editor can make no instance of it, and one it already made has lost its methods, while its member lists read as before.';
  let copy: string;
  if (!failed.restored) {
    copy = `${unusable} The editor compiled it again from the text it was built from, and that failed too${failed.restoredAs === '' ? '' : ` (${failed.restoredAs})`}, so it stays that way until the script compiles: reload it then, or restart the editor with editor_launch restart.`;
  } else if (unchanged) {
    copy =
      'The copy the editor holds was compiled again from the text it was built from, which puts it back as it was, with the members it held before, which listMembers lists.';
  } else {
    copy = `The copy the editor holds was compiled again from the text it was built from and changed even so${lost.length === 0 ? '' : `, and has lost ${lost.join(', ')}`}: anything diagnosed against it now is answered from what is left, and reloading it once it compiles rebuilds it.`;
  }
  const advice =
    failed.names.length === 0
      ? ''
      : ` If they deny a member of ${failed.names.join(' or ')} that its file declares, the editor's copy of that class is behind: reload that class first with reloadScript and then this script, the order that cleared it in the one project that has met this.`;
  const order =
    failed.builtOn === undefined
      ? advice
      : ` ${failed.builtOn}${failed.builtOnUnchecked === true ? advice : ''}`;
  return (
    `${failed.script} did not compile: Godot answered ${answered}. ${copy} ` +
    `script_diagnostics on it gives the errors.${order}`
  );
}

export function uncachedClassNote(types: readonly string[]): string {
  if (types.length === 0) {
    return '';
  }
  const one = types.length === 1;
  return (
    `${types.join(', ')} ${one ? 'is declared' : 'are declared'} in this project and missing from ` +
    `.godot/global_script_class_cache.cfg, so a game launched now would not resolve ${one ? 'it' : 'them'} ` +
    'either. Try editor_rescan first: it asks the editor already running and starts nothing, and it ' +
    'cleared this in 314ms in a second project with a 31-worker fan-out still importing. It is not ' +
    'always enough, because a file another engine has already imported reads as settled and the ' +
    'walk does not look inside it. project_import refresh_classes rewrites the cache from the ' +
    'declarations on disk and does reach that case, at the cost of a short headless engine, which ' +
    'is worth knowing when something else is already running against this project.'
  );
}

export function uncachedForTheEngineNote(projectPath: string, types: readonly UnloadedType[]): string {
  if (types.length === 0) {
    return '';
  }
  const one = types.length === 1;
  const named = types.map((type) => `${type.type} (${type.declaredIn})`).join(', ');
  const cacheExists = existsSync(join(projectPath, '.godot', 'global_script_class_cache.cfg'));
  const state = cacheExists
    ? `missing from .godot/global_script_class_cache.cfg, which is where the engine that compiled these scripts resolves a class name from, so the error is the cache being behind the files rather than the script.`
    : `the engine that compiled these scripts resolves a class name from .godot/global_script_class_cache.cfg, which has not been written yet, as in a project no editor has opened, so the error is the missing cache rather than the script.`;
  return (
    `${named} ${one ? 'is' : 'are'} declared in this project${cacheExists ? ' and' : ', but'} ${state} ` +
    `The cache was rebuilt from the declarations on disk before these scripts were compiled, and the rebuild could not list ${one ? 'it' : 'them'}. ` +
    'project_import refresh_classes names why under skipped.'
  );
}
