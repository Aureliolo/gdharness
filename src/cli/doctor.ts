import { formerEntry, registered } from '../harness-connect.js';
import { configPath } from '../harness-detection.js';
import { servedProject } from '../harness-recorded.js';
import { HARNESSES, type Harness } from '../harnesses.js';
import { defectRuntime as runtime, withoutMachinePaths } from '../issues.js';
import { isSameDirectory } from '../paths.js';
import { ownLine } from '../server-version.js';
import {
  inspectProject,
  loaderState,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  uncommittedProblem,
} from '../setup.js';
import { getLocalVersion } from '../version.js';
import { args } from './arguments.js';

function runtimeAutoloadLine(report: ReturnType<typeof inspectProject>): string {
  const loader = report.runtimeLoaderAutoload;
  const named = report.runtimeAutoloadPath;
  const shipped = {
    current: '',
    differs: ', which differs from the one this gdharness ships',
    missing: ', which is not in this project',
  }[loaderState(report.projectPath)];
  if (loader !== null) {
    return `registered through res://${loader.path}, as ${loader.name}${loader.exists ? '' : ', and that file is not in this project'}`;
  }
  if (named === `res://${RUNTIME_AUTOLOAD.path}`) {
    return `registered through ${named}, the loader gdharness ships${shipped}`;
  }
  if (named === `res://${RUNTIME_SCRIPT}`) {
    return `registered as the addon's own script, ${named}`;
  }
  return named === null ? 'not registered' : `registered through ${named}, this project's own`;
}

function configHolding(harness: Harness, projectPath: string): string | null {
  const former = formerEntry(harness, projectPath);
  if (former !== null && former.served !== null && isSameDirectory(former.served, projectPath)) {
    return former.path;
  }
  if (!registered(harness, projectPath)) {
    return null;
  }
  const served = harness.scope === 'home' ? servedProject(harness, projectPath) : null;
  return served === null || isSameDirectory(served, projectPath) ? configPath(harness, projectPath) : null;
}

function agentConfigLine(projectPath: string): string {
  const paths = [...new Set(HARNESSES.flatMap((harness) => configHolding(harness, projectPath) ?? []))];
  if (paths.length > 0) {
    return `agent config holding gdharness: ${paths.join(', ')}`;
  }
  const where = projectPath === process.cwd() ? '' : ` "${projectPath}"`;
  return `agent config: no agent of this project is connected. Run  ${ownLine(`setup${where} --<harness>`)}`;
}

function printDoctorReport(
  report: ReturnType<typeof inspectProject>,
  namesConfigs: boolean,
  print: (line: string) => void,
): void {
  for (const addon of report.addons) {
    print(
      `addons/${addon.name}: ${addon.installed ? `installed, ${addon.version ?? 'unknown version'}${addon.current ? '' : ' (not this version)'}` : 'missing'}`,
    );
  }
  print(`editor plugins enabled: ${report.pluginsEnabled.join(', ') || 'none'}`);
  print(`runtime autoload: ${runtimeAutoloadLine(report)}`);
  print(
    report.classCacheExists
      ? `class cache: ${report.staleClasses.length === 0 ? 'current' : `stale for ${report.staleClasses.join(', ')}`}`
      : 'class cache: missing',
  );
  for (const { name, path } of report.ignoredAutoloads) {
    print(
      `autoload ${name}: res://${path} is ignored by git, so a clone has it only once the project's own install step has put it there`,
    );
  }
  if (namesConfigs) {
    print(agentConfigLine(report.projectPath));
  }
  for (const problem of report.problems) {
    print(`problem: ${problem}`);
  }
}

interface DoctorOptions {
  readonly namesConfigs?: boolean;
  readonly settingUp?: boolean;
}

export function doctorReport(projectPath: string, options: DoctorOptions = {}): { commitLoader: boolean } {
  const inspected = inspectProject(projectPath);
  const uncommitted = uncommittedProblem(RUNTIME_AUTOLOAD.name, RUNTIME_AUTOLOAD.path);
  const commitLoader = options.settingUp === true && inspected.problems.includes(uncommitted);
  const report = commitLoader
    ? { ...inspected, problems: inspected.problems.filter((problem) => problem !== uncommitted) }
    : inspected;
  const shareable = args.includes('--report');
  const scrubbed = (text: string): string => (shareable ? withoutMachinePaths(text) : text);
  if (args.includes('--json')) {
    console.log(
      JSON.stringify(report, (_, value: unknown) => (typeof value === 'string' ? scrubbed(value) : value), 2),
    );
  } else {
    if (shareable) {
      console.log(`gdharness ${getLocalVersion()} on ${runtime()}, ${process.platform} ${process.arch}`);
    }
    printDoctorReport(report, options.namesConfigs === true, (line) => {
      console.log(scrubbed(line));
    });
  }
  if (report.problems.length > 0) {
    process.exitCode = 1;
  }
  return { commitLoader };
}
