import { runEngine } from '../../src/engine-run.js';

const ran = await runEngine(process.execPath, ['-e', '']);
process.stdout.write(`${JSON.stringify({ exitCode: ran.exitCode, failure: ran.failure })}\n`);
process.exit(0);
