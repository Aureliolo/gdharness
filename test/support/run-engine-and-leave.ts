import { runEngine } from '../../src/engine-run.js';

const ran = await runEngine('cmd.exe', ['/c', 'exit', '0']);
process.stdout.write(`${JSON.stringify({ exitCode: ran.exitCode, failure: ran.failure })}\n`);
