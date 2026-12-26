import type { ProfileTotals } from '../../../src/script-profile.js';
import { profileAnswer } from '../../../src/server/profile.js';

export const totals = (functions: ProfileTotals['functions']): ProfileTotals => ({
  startedAt: 0,
  lastFrameAt: 10,
  frames: 3,
  complete: true,
  unreadable: 0,
  engineCalls: true,
  functions,
});

export const answer = (reading: Partial<Parameters<typeof profileAnswer>[0]>): Record<string, unknown> =>
  profileAnswer(
    { through: 'gdharness', running: false, totals: null, coveredMs: 0, runtimeAddon: true, ...reading },
    30,
  );
