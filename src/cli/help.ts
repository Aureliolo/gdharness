import { displayPath } from '../harness-detection.js';
import { HARNESSES } from '../harnesses.js';
import { ownLine } from '../server-version.js';
import { getLocalVersion } from '../version.js';

export function printHelp(): void {
  console.log(
    `
gdharness v${getLocalVersion()}, a harness for driving a Godot 4 project from an agent

Usage:
  gdharness [server flags]           Start the MCP server (default). It lists every tool unless
                                     --tools LIST, else GDHARNESS_TOOLS, names families from project,
                                     scene, script-and-resource, editor, runtime and debug, with
                                     commas between, or says lean: the list is then tool_help and
                                     tool_call, which find and run all the others.
                                     --read-only, else GDHARNESS_READ_ONLY=1, refuses every op
                                     that changes something. --protect LIST, else
                                     GDHARNESS_PROTECT, names project folders it does not write.
  gdharness setup [project] [--no-runtime] [--no-connect] [--no-skill] [--merge] [--yes]
                  [--dry-run] [--<harness>]
                                     Install the addons into the project, enable the editor
                                     ones, register the runtime autoload unless --no-runtime,
                                     and rebuild the class list. Then register the server with your
                                     harnesses: the ones you name by flag, or, at a terminal,
                                     whichever are found here or on this machine, one question
                                     each. With no terminal and no flags it writes the ones this
                                     project already uses and names the rest. --yes skips the
                                     questions and does the same. Nothing outside the project is
                                     written without a flag or a typed yes. It also writes the
                                     gdharness skill into .agents/skills, unless --no-skill.
                                     --merge also sets a git merge driver that merges scenes,
                                     resources and project.godot by node and property, not by line.
                                     --dry-run prints what it would write, and writes nothing.
  gdharness upgrade [project]        Reinstall the addons at this version and re-pin every config
                                     that already names gdharness. Asks nothing, and touches no
                                     other config. Then reconnect the MCP server, and after that
                                     restart an open editor when the upgrade output asks for it.
  gdharness uninstall [project] [--<harness>]
                                     Remove the addons, the editor plugins, the runtime
                                     autoload, the skill, the merge driver and gdharness's entry in every config
                                     it can parse. Other servers in those files are
                                     untouched. A machine-wide config may serve another project,
                                     so it is named rather than edited unless you ask by flag.
  gdharness harnesses                Every harness, its flag and the file it reads
  gdharness doctor [project] [--json] [--report]
                                     Check the install and name each problem. Exits 1 if there
                                     is one. --report writes the project and home folders as
                                     <project> and ~, for a bug report.
  gdharness hook                     Claude Code's PostToolUse hook: reads the event on standard
                                     input, compiles the edited .gd file and exits 2 with its
                                     errors.
  gdharness runtime on|off [project] Register or remove the runtime autoload. A release export
                                     leaves it out
  gdharness classes [project]        Rebuild .godot/global_script_class_cache.cfg from disk
  gdharness check [project]          Compile every script of the project. Exit 1 when one does
                                     not compile.
  gdharness ci [project] [--overwrite]
                                     Write .github/workflows/gdharness.yml at the repository's
                                     root: it installs this Godot and this gdharness, checks the
                                     scripts, and runs the gdUnit4 and GUT suites where there are some.
                                     A file already there is kept unless --overwrite.
  gdharness test [project] [suite ...] [--engines N] [--slots DIR] [--slot-count N]
                 [--silence S] [--deadline S] [--memory-budget GB] [--tests DIR] [--changed-only]
                 [--reach-also PATH] [--whole-tree] [--import] [--godot PATH] [--godot-version V]
                 [--order reversed|named|SEED] [--print-output] [--verbose] [--engine-arg ARG ...]
                 [--cores N] [--keep-slower-than S] [--result FILE] [--times FILE] [--runner]
                 [--gut]
                                     Run the project's gdUnit4 suites over several engines and
                                     judge every line they print: exit 1 on a failing case, an
                                     engine error no case declared, a case that never finished
                                     or a leak at exit. A suite is a script, a directory, or
                                     script.gd:test_case for one case. --changed-only leaves out
                                     suites that passed on exactly the files their engine loaded,
                                     all unchanged, and still compiles every script. --whole-tree
                                     names each script that makes suites depend on every file,
                                     with the line, and runs nothing. --print-output prints what
                                     every engine printed, for a benchmark run by hand. --verbose
                                     starts every engine verbose, so a leak at exit is named.
                                     --engine-arg gives every engine one entry of project_test's
                                     engineArgs, so --time-scale 20 is two. Every run names the
                                     engine that held the most private memory. --memory-budget
                                     ends an engine holding more than GB gigabytes of it.
                                     --keep-slower-than keeps the log of each engine that ran a
                                     case past S seconds, in a passing run too, and names it in
                                     the result as slowCases. --result writes the outcome, each
                                     suite's time and every problem as JSON. --times
                                     deals by and records into FILE instead of the project's own
                                     times. --runner prints the shipped runner's path.
                                     A project with GUT and no gdUnit4 runs its GUT suites
                                     instead, and --gut picks them where both are installed.
                                     GUT suites run in one engine with no kept passes, ended
                                     past --deadline seconds (600), and take only --godot,
                                     --deadline, --tests and --engine-arg.
                                     https://aureliolo.github.io/gdharness/test-options.html has the
                                     rest.
  gdharness playtest [project] [file ...] [--godot PATH] [--deadline S]
                                     Run saved play tests, the files named or every *.play.json
                                     of the project, each in a headless game of its own: exit 1
                                     when a step fails or errors, or the game crashes, hangs
                                     past S seconds (300) or ends before its last step. A file
                                     is {"steps": [...]}, with "watch", "scene" and "seed", its
                                     steps as runtime_input sequence takes them.
  gdharness spread [project] SCENE [--workers N] [--slots DIR] [--slot-count N] [--silence S]
                   [--deadline S] [--godot PATH] [--godot-version V] [--cores N] [-- ARGS]
                                     Play a bench scene's runs over several headless engines,
                                     each in an engine slot, then gather every run's outcome in
                                     run order and print the bench's table: exit 1 when a worker
                                     failed or did not play its whole share. The bench asks
                                     GdhShare.outcomes for each arm's runs. ARGS go to every
                                     engine. https://aureliolo.github.io/gdharness/spread.html has
                                     the rest.
  gdharness lsp [project] [--port N] [--wait S]
                                     Bridge a stdio LSP client to the GDScript language server
                                     of the project's open editor, which it never starts: the
                                     port named, else GDHARNESS_LSP_PORT, else the one each
                                     editor of the project records, else 6005. Waits S seconds
                                     (20) for one serving this project. Exit 1 when none does.
  gdharness editor open [project] [--hidden [--draws]] [--silent] [--until PID]
                                     Open the project's editor as editor_launch open does, unless
                                     one is running. --until PID: the editor saves and quits once
                                     that process has gone. Exit 1 when it could not be opened.
  gdharness version                  Show the installed version
  gdharness help                     Show this help

The project defaults to the directory you are in, and has to hold a project.godot either way.
Godot is found through GODOT_PATH, else in the usual places.
Where this says gdharness, run  ${ownLine('')}
Docs: https://aureliolo.github.io/gdharness
`.trim(),
  );
}

export function printHarnesses(): void {
  const width = Math.max(...HARNESSES.map((harness) => harness.name.length));
  for (const scope of ['project', 'home'] as const) {
    console.log(
      scope === 'project'
        ? 'Configured inside the project. Written when set up here, or when named.'
        : '\nNo project-level config exists for these, so they are written only when named.',
    );
    for (const harness of HARNESSES.filter((known) => known.scope === scope)) {
      console.log(`  --${harness.id.padEnd(24)}${harness.name.padEnd(width + 2)}${displayPath(harness)}`);
    }
  }
}
