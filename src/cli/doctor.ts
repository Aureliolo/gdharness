import { inspectProject, loaderState, RUNTIME_AUTOLOAD, RUNTIME_SCRIPT } from '../setup.js';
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

function printDoctorReport(report: ReturnType<typeof inspectProject>): void {
  for (const addon of report.addons) {
    console.log(
      `addons/${addon.name}: ${addon.installed ? `installed, ${addon.version ?? 'unknown version'}${addon.current ? '' : ' (not this version)'}` : 'missing'}`,
    );
  }
  console.log(`editor plugins enabled: ${report.pluginsEnabled.join(', ') || 'none'}`);
  console.log(`runtime autoload: ${runtimeAutoloadLine(report)}`);
  console.log(
    report.classCacheExists
      ? `class cache: ${report.staleClasses.length === 0 ? 'current' : `stale for ${report.staleClasses.join(', ')}`}`
      : 'class cache: missing',
  );
  for (const { name, path } of report.ignoredAutoloads) {
    console.log(
      `autoload ${name}: res://${path} is ignored by git, so a clone has it only once the project's own install step has put it there`,
    );
  }
  for (const problem of report.problems) {
    console.log(`problem: ${problem}`);
  }
}

export function doctorReport(projectPath: string): void {
  const report = inspectProject(projectPath);
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorReport(report);
  }
  if (report.problems.length > 0) {
    process.exitCode = 1;
  }
}
