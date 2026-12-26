import assert from 'node:assert/strict';
import type { ProfileTotals } from '../../src/profile-totals.js';
import { type profileAnswer, profileOnStart } from '../../src/server/profile.js';
import { answer, totals } from '../support/regression/profile-readings.js';

export function checksAnswerNotes(): void {
  const say = (reading: Partial<Parameters<typeof profileAnswer>[0]>): string =>
    String(answer(reading)['note']);
  assert.match(say({ running: true }), /^The game has not connected to the profiler yet/);
  assert.match(say({}), /^The game never connected to the profiler, so nothing was measured/);
  assert.equal(
    answer({ totals: totals({}) })['note'],
    undefined,
    'the engine’s own totals need nothing said',
  );
  assert.match(
    say({ totals: { ...totals({}), engineCalls: false } }),
    /^Calls through engine methods, such as callv, stay in the caller's selfMs.*engineCalls: true/,
    'a profile without timed native calls says where the callv time went and how to time it apart',
  );
  assert.match(
    say({ totals: (({ engineCalls: _off, ...rest }) => rest)(totals({})) }),
    /engineCalls: true/,
    'a profile written without the field reads as untimed',
  );
  const numbered = (firstFrame: number, lastFrame: number, frames: number, runtimeAddon = false): string =>
    say({ runtimeAddon, totals: { ...totals({}), complete: false, firstFrame, lastFrame, frames } });
  assert.match(
    numbered(18, 29, 12),
    / The profiler came on at the game's frame 18, so its first 18 frames are not in these, the main scene's _ready among them: without the runtime addon nothing holds the game's start until the profiler is on\./,
  );
  assert.match(
    numbered(1, 29, 29, true),
    / The profiler came on at the game's frame 1, so its first frame is not in these, the main scene's _ready among them\.(?: |$)/,
  );
  assert.match(
    numbered(0, 29, 27),
    / 3 of the game's frames between the first and the last that arrived did not arrive, so their script time is not in these\./,
  );
  assert.match(numbered(0, 29, 29), / One of the game's frames between the first and the last/);
  assert.doesNotMatch(
    numbered(0, 29, 30),
    /came on at the game's frame|did not arrive/,
    'all 30 from the start',
  );
  assert.match(
    numbered(0, 29, 30),
    /^These are the 30 frames that arrived, summed/,
    'which still says what it is',
  );
  assert.match(
    say({ running: true, totals: totals({}) }),
    /^The engine's totals arrived while the game is still running, which it sends only when the profiler is switched off, so the game itself, through EngineDebugger, switched it off before the game ended\. They cover the run up to then and nothing after\.$/,
  );
  assert.match(
    say({ running: true, totals: totals({}), through: 'editor' }),
    /so the editor's Profiler tab or the game itself, through EngineDebugger, switched it off/,
  );
  const partial = { ...totals({}), complete: false };
  assert.match(
    say({ running: true, totals: partial }),
    /^The run is still going, so these are the 3 frames summed so far, written at most half a second behind\.$/,
  );
  assert.match(say({ running: true, totals: partial, through: 'editor' }), /summed so far\.$/);
  assert.match(say({ totals: { ...partial, frames: 1 } }), /^These are the one frame that arrived, summed/);
  assert.match(
    say({ totals: partial }),
    /^These are the 3 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\. The runtime addon switches the profiler off as the game quits, and did not here, for one of three reasons\. It may no longer have been running in this game by then, which a project can arrange for some scenes\. The game may have ended without taking its tree down, as a crash or a kill does\. Or the totals did not reach the debugger before the game exited, which the game then says in its output\. Not in them is any script time after the last frame sent: a frame still queued as the game exited, .* and what scripts did as it quit, such as in _exit_tree\. That can be nothing: a scene that does its work in _ready and quits has all of it in its first frame\.$/,
  );
  assert.doesNotMatch(
    say({ totals: partial }),
    /setup installs it|no gdharness runtime addon/,
    'a project with the addon is not told to install it',
  );
  for (const [dropped, said] of [
    [1, 'one message'],
    [40, '40 messages'],
  ] as const) {
    assert.match(
      say({ totals: { ...partial, dropped } }),
      new RegExp(
        `^These are the 3 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\\. The game's debugger queue dropped ${said}, the engine reported, and those can be a frame or the totals: the queue holds as many as the project's network/limits/debugger/max_queued_messages, and raising it makes room\\. Not in them is any script time`,
      ),
    );
  }
  assert.doesNotMatch(say({ totals: { ...partial, dropped: 2 } }), /did not here/);
  assert.match(
    say({ totals: partial, runtimeAddon: false }),
    /switched off\. This project has no gdharness runtime addon, .*: setup installs it\. Not in them is any script time/,
  );
  assert.match(
    say({ totals: { ...partial, frames: 0 } }),
    /ended before a frame of the profile reached this server: .* The runtime addon switches the profiler off as the game quits, and did not here/,
  );
  assert.match(
    say({ totals: { ...partial, frames: 0 }, runtimeAddon: false, through: 'editor' }),
    /ended before a frame of the profile reached the editor.*This project has no gdharness runtime addon/,
  );
  assert.match(
    say({ totals: { ...totals({}), unreadable: 1 } }),
    /^1 message from the game could not be read/,
  );
  assert.match(
    say({ totals: { ...totals({}), unreadable: 2 } }),
    /^2 messages from the game could not be read/,
  );
  assert.match(
    say({ running: true, totals: { ...partial, frames: 0 } }),
    /^The profiler is on and the game has not finished its first frame yet: .*the engine's own totals arrive when the game quits\.$/,
  );
  assert.match(say({ running: true, totals: { ...partial, frames: 1 } }), /one frame summed so far/);

  const atCap = { ...partial, frameFunctions: 1536, cappedFrames: 1, totalCapped: false };
  assert.match(
    say({ running: true, totals: atCap }),
    /1 of the 3 frames carried the most functions the profiler asks for in one, 1536, so the functions with the least time in it are not counted there: 1536 is kept below the game's debugger queue \(network\/limits\/debugger\/max_queued_messages\)/,
  );
  assert.match(
    say({ running: true, totals: { ...atCap, cappedFrames: 3 } }),
    /All 3 frames carried .* in them/,
  );
  assert.match(say({ running: true, totals: { ...atCap, frames: 1 } }), /The one frame carried .* in it/);
  assert.match(
    say({ totals: { ...totals({}), frameFunctions: 1536, cappedFrames: 0, totalCapped: true } }),
    /^The engine's totals carried the most functions the profiler asks for, 1536, so the functions with the least time are not in them/,
  );
  const atTheCap = (lastSeconds: number): ProfileTotals => ({
    ...totals({
      'res://squads.gd::4::Squads.busy': { calls: 10, selfSeconds: 0.4, totalSeconds: 0.4 },
      'res://squads.gd::9::Squads.idle': { calls: 0, selfSeconds: lastSeconds, totalSeconds: lastSeconds },
    }),
    frameFunctions: 1536,
    cappedFrames: 0,
    totalCapped: true,
  });
  assert.match(
    say({ totals: atTheCap(0.001) }),
    /1536, so the functions with the least time are not in them/,
  );
  assert.match(
    say({ totals: atTheCap(0) }),
    /^The engine's totals carried the most functions the profiler asks for, 1536, and the last of them took no measurable time, so neither did any left out: the time is all here/,
  );
  assert.equal(
    answer({ totals: { ...totals({}), frameFunctions: 1536, cappedFrames: 4, totalCapped: false } })['note'],
    undefined,
    'totals under the cap make the capped frames before them moot',
  );
  assert.doesNotMatch(say({ running: true, totals: { ...atCap, cappedFrames: 0 } }), /carried the most/);
  assert.doesNotMatch(say({ running: true, totals: { ...partial, cappedFrames: 2 } }), /carried the most/);
  assert.match(
    say({
      totals: totals({
        '#2155': { calls: 880, selfSeconds: 0.2, totalSeconds: 0.3 },
        '#2386': { calls: 60, selfSeconds: 0.01, totalSeconds: 0.01 },
        '#99': { calls: 0, selfSeconds: 9, totalSeconds: 9 },
        'res://a.gd::1::f': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      }),
    }),
    /^2 functions arrived without their names, shown as # and the number the engine gave them: .*They are script functions of the game/,
  );

  assert.equal(profileOnStart(false, 'gdharness', true), undefined, 'a start that did not ask says nothing');
  assert.match(
    String(profileOnStart(true, 'editor', true)?.totals),
    /^On from the game's start, through the editor's debugger session\. .*replace the sum when the game quits\.$/,
  );
  assert.match(
    String(profileOnStart(true, 'gdharness', false)?.totals),
    /through the process that keeps the run\. .*which takes the runtime addon: without it the frames that arrived before the exit are what is kept\.$/,
  );
}
