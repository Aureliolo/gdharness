import assert from 'node:assert/strict';
import type { SourceOf } from '../../src/profile-rows.js';
import { profiledFunctions } from '../../src/profile-rows.js';
import type { ProfileTotals } from '../../src/profile-totals.js';
import { profileAnswer } from '../../src/server/profile.js';
import { get } from '../support/json.js';
import { answer, totals } from '../support/regression/profile-readings.js';

export function checksOverheadAndThreadNotes(): void {
  const calibrated = totals({
    'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
      calls: 10_000,
      selfSeconds: 0.02,
      totalSeconds: 0.02,
    },
    'res://addons/gdharness_runtime/runtime_autoload.gd::300::_calibrate_the_profiler': {
      calls: 1,
      selfSeconds: 0.005,
      totalSeconds: 0.025,
    },
    'res://squads.gd::40::Squads.fits': { calls: 600_000, selfSeconds: 1.3, totalSeconds: 1.3 },
    'res://squads.gd::12::Squads.joined': { calls: 10, selfSeconds: 0.5, totalSeconds: 1.8 },
  });
  const costed = profiledFunctions(calibrated, 10);
  assert.deepEqual(
    [costed.perCallUs, costed.counted, costed.scriptMs, costed.overheadDominated],
    [2, 2, 1800, 1],
    'two microseconds a call, and the two calibration rows counted nowhere',
  );
  assert.deepEqual(
    costed.functions.map((one) => [one.function, one.overheadMs]),
    [
      ['Squads.fits', 1200],
      ['Squads.joined', undefined],
    ],
    'the hot predicate is mostly the profiler; the function doing the work is not',
  );
  const costNote = String(answer({ totals: calibrated })['note']);
  assert.match(
    costNote,
    /^The profiler costs about 2µs a call in this run, measured on an empty function the runtime addon calls as it goes on, .* One function has at least half its selfMs in it: Squads\.fits\. Its row carries that share as overheadMs\. That much of its time is the profiler's and goes once the profiler is off, whether the function is inlined or not\. What inlining saves is the call itself, .* not the work inside it\.$/,
    costNote,
  );
  assert.equal(get(answer({ totals: calibrated }), 'perCallOverheadUs'), 2);
  assert.equal(
    get(
      answer({
        totals: totals({
          'res://squads.gd::40::Squads.fits': { calls: 600_000, selfSeconds: 1.3, totalSeconds: 1.3 },
        }),
      }),
      'perCallOverheadUs',
    ),
    undefined,
    'and without the runtime addon there is no measurement to report',
  );
  const served = totals({
    'res://addons/gdharness_runtime/runtime_changes.gd::565::_argument_count_refused': {
      calls: 3,
      selfSeconds: 0.006,
      totalSeconds: 0.006,
    },
    'res://addons/gdharness_runtime/runtime_autoload.gd::120::_send_response': {
      calls: 3,
      selfSeconds: 0.001,
      totalSeconds: 0.001,
    },
    'res://main.gd::15::press': { calls: 3, selfSeconds: 0.003, totalSeconds: 0.0035 },
    'res://main.gd::11::step': { calls: 3, selfSeconds: 0.0005, totalSeconds: 0.0005 },
    'res://gdharness/loader.gd::27::_ready': { calls: 1, selfSeconds: 0.779, totalSeconds: 0.78 },
    'res://gdharness/loader_menu.gd::4::open': { calls: 1, selfSeconds: 0.0002, totalSeconds: 0.0002 },
  });
  const servedTable = profiledFunctions(served, 1);
  assert.deepEqual(
    [servedTable.functions.map((one) => one.function), servedTable.counted, servedTable.scriptMs],
    [['press'], 3, 3.7],
    "a limit of one returns the game's costliest function, and the runtime's rows count nowhere in the game's",
  );
  const servedAnswer = answer({ totals: served });
  assert.deepEqual(
    [get(servedAnswer, 'runtimeAddonMs'), get(servedAnswer, 'runtimeAddonFunctions')],
    [786, 3],
    'the addon and its loader are summed apart rather than dropped',
  );
  assert.match(
    String(servedAnswer['note']),
    /The gdharness runtime's own functions, its addon's and those of the loader that starts it, took 786ms of self time over 3 functions, starting the runtime as the game starts, answering tools such as runtime_invoke and sending the profile\. They are left out of functions, functionsCounted and scriptMs and summed under runtimeAddonMs/,
    `the note says where the addon's time went: ${String(servedAnswer['note'])}`,
  );
  assert.equal(
    get(answer({ totals: calibrated }), 'runtimeAddonMs'),
    undefined,
    'the calibration rows are the profiler measuring itself, not the addon serving a tool',
  );
  const hot = (count: number): ProfileTotals =>
    totals({
      'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
        calls: 10_000,
        selfSeconds: 0.02,
        totalSeconds: 0.02,
      },
      ...Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `res://squads.gd::${index + 1}::Squads.hot${index}`,
          { calls: 100_000, selfSeconds: 0.2 + index * 0.01, totalSeconds: 0.2 + index * 0.01 },
        ]),
      ),
    });
  assert.match(
    String(answer({ totals: hot(2) })['note']),
    /2 functions have at least half their selfMs in it: Squads\.hot1 and Squads\.hot0\. Their rows carry that share as overheadMs\. That much of their time/,
  );
  assert.match(
    String(answer({ totals: hot(7) })['note']),
    /7 functions have at least half their selfMs in it: Squads\.hot6, Squads\.hot5, Squads\.hot4, Squads\.hot3, Squads\.hot2 and 2 more\. Their rows carry/,
  );
  const heavy = (count: number): ProfileTotals => ({
    ...hot(count),
    functions: {
      ...hot(count).functions,
      'res://squads.gd::90::Squads.heavy': { calls: 1, selfSeconds: 5, totalSeconds: 5 },
    },
  });
  const limited = (count: number, limit: number): string =>
    String(
      profileAnswer(
        { through: 'gdharness', running: false, totals: heavy(count), coveredMs: 0, runtimeAddon: true },
        limit,
      )['note'],
    );
  assert.match(
    limited(7, 1),
    /: Squads\.hot6, Squads\.hot5, Squads\.hot4, Squads\.hot3, Squads\.hot2 and 2 more\. Their rows, which carry that share as overheadMs, come after the one row returned\. limit 8 returns them all\. That much/,
  );
  assert.match(
    limited(7, 3),
    / and 2 more\. Their rows carry that share as overheadMs, and 2 of them are among the 3 rows returned\. limit 8 returns them all\. That much/,
  );
  assert.match(limited(7, 2), / and 1 of them is among the 2 rows returned\. limit 8 returns them all\./);
  assert.match(limited(7, 8), / and 2 more\. Their rows carry that share as overheadMs\. That much/);
  assert.match(
    limited(1, 1),
    /One function has at least half its selfMs in it: Squads\.hot0\. Its row, which carries that share as overheadMs, comes after the one row returned\. limit 2 returns it\. That much of its time/,
  );
  assert.match(
    String(
      profileAnswer(
        { through: 'gdharness', running: false, totals: hot(7), coveredMs: 0, runtimeAddon: true },
        1,
      )['note'],
    ),
    / and 2 more\. Their rows carry that share as overheadMs, and the one row returned is one of them\. limit 7 returns them all\./,
  );

  const squadsWithSuper = [
    'class_name Squads',
    'extends Base',
    ...Array.from({ length: 8 }, () => ''),
    'func joined() -> void:',
    '\tsuper()',
    '',
  ].join('\n');
  const threaded = (coveredMs: number, readSource?: SourceOf): string =>
    String(
      answer({
        totals: calibrated,
        coveredMs,
        ...(readSource === undefined ? {} : { sourceOf: readSource }),
      })['note'],
    );
  assert.match(
    threaded(100),
    / scriptMs, 1800ms, is more than the 100ms the profile covers\. One thread cannot spend more time than passes, so that is functions running on several threads at once, through WorkerThreadPool or Thread\. The engine adds every thread's time to the same function and does not say which thread a call ran on, so a function's selfMs is summed over every thread it ran on rather than taken out of frames, and a function that waits for the others, through wait_for_group_task_completion or wait_to_finish, has the wait in its own selfMs as well\./,
  );
  assert.doesNotMatch(threaded(1800), /is more than the/, 'no more than the time covered is one thread');
  assert.match(threaded(1799), /scriptMs, 1800ms, is more than the 1799ms/);
  assert.match(
    threaded(100, (script) => (script === 'res://squads.gd' ? squadsWithSuper : null)),
    /is more than the 100ms the profile covers\. The super calls above, counted twice, can account for some or all of that\. Whatever they do not is functions running on several threads at once/,
  );
}
