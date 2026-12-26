import assert from 'node:assert/strict';
import type { Socket } from 'node:net';
import { GodotDAPClient } from '../../src/dap-client.js';
import { handleDAPTool } from '../../src/dap-tools.js';
import { get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';

export async function testAVariablesReadSaysWhatItCouldNotRead(): Promise<void> {
  const adapter =
    (scopes: readonly Record<string, unknown>[]): FramedPeerHandler =>
    (message, socket) => {
      answerAVariablesReadRequest(message, socket, scopes);
    };

  const both = [
    { name: 'Locals', variablesReference: 1 },
    { name: 'Members', variablesReference: 2 },
  ];
  await withFramedPeer(adapter(both), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const answer = JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown;
      assert.deepEqual(
        get(answer, 'scopes'),
        [
          { name: 'Locals', variables: [{ name: 'health', value: '3' }] },
          { name: 'Members', variables: null },
        ],
        `the values that came are answered, and the ones that did not are not given as none: ${JSON.stringify(answer)}`,
      );
      assert.deepEqual(get(answer, 'valuesMissing'), ['Members'], 'naming the scope that went unanswered');
      assert.match(String(get(answer, 'note')), /unknown rather than empty/);

      const gone = await handleDAPTool(client, 'dap_get_variables', { frameId: 7 });
      const said = textOf({ jsonrpc: '2.0', result: gone }) ?? '';
      assert.equal(gone.isError, true, `a frame the stack does not hold is refused: ${said}`);
      assert.match(said, /has no frame 7\. Its frames are 0, 1\./, `naming the frames it does hold: ${said}`);
      assert.doesNotMatch(said, /editor_run/, `without sending the caller to start a game: ${said}`);
    } finally {
      await client.abandon();
    }
  });

  await withFramedPeer(adapter([]), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const said = textOf({ jsonrpc: '2.0', result: read }) ?? '';
      assert.equal(read.isError, true, `scopes that never came are not an empty frame: ${said}`);
      assert.match(said, /The scopes of frame 0 did not arrive from the game within 1\.5s/, said);
    } finally {
      await client.abandon();
    }
  });
}

function answerAVariablesReadRequest(
  message: Record<string, unknown>,
  socket: Socket,
  scopes: readonly Record<string, unknown>[],
): void {
  const command = String(message['command']);
  const answer = (success: boolean, body: Record<string, unknown>): void => {
    writeAdapterResponse(socket, message, success, body);
  };
  const reference = get(message['arguments'], 'variablesReference');
  if (command === 'threads') {
    answer(true, { threads: [{ id: 1, name: 'Main' }] });
  } else if (command === 'stackTrace') {
    answer(true, {
      stackFrames: [
        { id: 0, name: '_ready', line: 3 },
        { id: 1, name: '_enter', line: 9 },
      ],
    });
  } else if (command === 'scopes') {
    answer(true, { scopes });
  } else if (command === 'variables') {
    answer(reference === 1, reference === 1 ? { variables: [{ name: 'health', value: '3' }] } : {});
  } else {
    answer(true, {});
  }
}

function writeAdapterResponse(
  socket: Socket,
  message: Record<string, unknown>,
  success: boolean,
  body: Record<string, unknown>,
): void {
  socket.write(
    frameJsonRpc({
      seq: 1,
      type: 'response',
      request_seq: message['seq'],
      command: String(message['command']),
      success,
      ...(success ? { body } : { message: 'unknown' }),
    }),
  );
}

export async function testAnEvaluateIsAskedOnlyWhereTheGameCanAnswer(): Promise<void> {
  const evaluated: number[] = [];
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const answer = (body: Record<string, unknown>): void => {
      socket.write(
        frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
      );
    };
    const args = message['arguments'];
    if (command === 'threads') {
      answer({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      answer({
        stackFrames: [
          { id: 0, name: 'add', line: 11 },
          { id: 1, name: 'tripled', line: 38 },
        ],
      });
    } else if (command === 'scopes') {
      const base = Number(get(args, 'frameId')) * 2;
      answer({
        scopes: [
          { name: 'Locals', variablesReference: base + 1 },
          { name: 'Members', variablesReference: base + 2 },
        ],
      });
    } else if (command === 'variables') {
      answer({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else if (command === 'evaluate') {
      evaluated.push(Number(get(args, 'frameId')));
      answerAnEvaluateOfTheStandIn(args, evaluated.length, answer, () => {
        socket.write(
          frameJsonRpc({
            seq: 1,
            type: 'response',
            request_seq: message['seq'],
            command,
            success: false,
            message: 'timeout',
          }),
        );
      });
    } else {
      answer({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const scopes = get(JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown, 'scopes');
      assert.deepEqual(
        get(scopes, 0, 'variables'),
        [{ name: 'amount', value: '5' }],
        `the compiler's own locals are left out: ${JSON.stringify(scopes)}`,
      );

      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const workedSaid = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, workedSaid);
      assert.deepEqual(
        JSON.parse(workedSaid),
        { frame: 0, expression: 'amount * 3', value: '15', type: 'int' },
        'asked again once the game had answered',
      );
      assert.deepEqual(evaluated, [0, 0, 0], 'on the frame asked for');
      const nil = await handleDAPTool(client, 'dap_evaluate', { expression: 'missing' });
      assert.match(
        String(get(JSON.parse(textOf({ jsonrpc: '2.0', result: nil }) ?? '{}') as unknown, 'note')),
        /^null is also what an expression comes to when it does not parse or fails as it runs\. For a game the editor plays, why reaches only the editor's Debugger panel/,
        'a null through the adapter is not passed off as the value',
      );
      evaluated.pop();

      const static_ = await handleDAPTool(client, 'dap_evaluate', { expression: 'value', frameId: 1 });
      const said = textOf({ jsonrpc: '2.0', result: static_ }) ?? '';
      assert.equal(static_.isError, true, said);
      assert.match(
        said,
        /: Frame 1 has no instance of its script to evaluate on, as a static function called on its class has none/,
        said,
      );
      assert.deepEqual(evaluated, [0, 0, 0], `and the game is not asked there: ${said}`);
      client.engineVersion = '4.8.stable.official.test';
      const answered = await handleDAPTool(client, 'dap_evaluate', { expression: 'value', frameId: 1 });
      assert.notEqual(
        answered.isError,
        true,
        `4.8 is asked there: ${textOf({ jsonrpc: '2.0', result: answered })}`,
      );
      assert.equal(evaluated.length, 4, 'and the game is asked');
    } finally {
      await client.abandon();
    }
  });
}

function variablesOfAFrameOfTheStandIn(reference: number): readonly Record<string, unknown>[] {
  if (reference === 1) {
    return [
      { name: 'amount', value: '5' },
      { name: '@counter_pos', value: '0' },
    ];
  }
  return reference === 2 ? [{ name: 'self', value: 'Main' }] : [];
}

function answerAnEvaluateOfTheStandIn(
  args: unknown,
  asked: number,
  answer: (body: Record<string, unknown>) => void,
  timedOut: () => void,
): void {
  if (get(args, 'expression') === 'missing') {
    answer({ result: '<null>', type: 'Nil', variablesReference: 0 });
  } else if (asked > 2) {
    answer({ result: '15', type: 'int', variablesReference: 0 });
  } else {
    timedOut();
  }
}

export async function testAnEvaluateAnsweredLateRunsOnce(): Promise<void> {
  let runs = 0;
  const game: { pending: boolean; stored: string | null } = { pending: false, stored: null };
  let held: Promise<void> = Promise.resolve();
  const evaluateLikeTheAdapter = async (
    reply: (body: Record<string, unknown> | null) => void,
  ): Promise<void> => {
    if (game.stored === null && !game.pending) {
      runs += 1;
      game.pending = true;
      setTimeout(() => {
        game.pending = false;
        game.stored = '15';
      }, 2500);
    }
    const until = Date.now() + 5000;
    while (game.stored === null && Date.now() < until) {
      await delay(20);
    }
    const value = game.stored;
    game.stored = null;
    reply(value === null ? null : { result: value, type: 'int', variablesReference: 0 });
  };
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const reply = (body: Record<string, unknown> | null): void => {
      socket.write(
        frameJsonRpc({
          seq: 1,
          type: 'response',
          request_seq: message['seq'],
          command,
          success: body !== null,
          ...(body === null ? { message: 'timeout' } : { body }),
        }),
      );
    };
    const args = message['arguments'];
    if (command === 'evaluate') {
      held = held.then(() => evaluateLikeTheAdapter(reply));
    } else if (command === 'threads') {
      reply({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      reply({ stackFrames: [{ id: 0, name: 'add', line: 11 }] });
    } else if (command === 'scopes') {
      reply({
        scopes: [
          { name: 'Locals', variablesReference: 1 },
          { name: 'Members', variablesReference: 2 },
        ],
      });
    } else if (command === 'variables') {
      reply({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else {
      reply({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500, evaluateMs: 9000 });
    try {
      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const said = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, said);
      assert.equal(get(JSON.parse(said) as unknown, 'value'), '15', said);
      assert.equal(runs, 1, 'the game ran the expression once');
    } finally {
      await client.abandon();
    }
  });
}

export async function testAStepAnswersWhereItLanded(): Promise<void> {
  let line = 30;
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'Main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [{ id: 0, name: '_ready', line }] }
          : {};
    const stop = (): void => {
      socket.write(
        frameJsonRpc({ seq: 2, type: 'event', event: 'stopped', body: { reason: 'step', threadId: 1 } }),
      );
    };
    if (command === 'next' && line === 31) {
      line = 32;
      stop();
    }
    socket.write(
      frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
    );
    if (command === 'next' && line === 30) {
      setTimeout(() => {
        line = 31;
        stop();
      }, 300);
    }
  };

  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { stepMs: 1000 });
    try {
      const over = await handleDAPTool(client, 'dap_step_over', {});
      const landed = JSON.parse(textOf({ jsonrpc: '2.0', result: over }) ?? '{}') as unknown;
      assert.equal(
        get(landed, 'heldAgain'),
        true,
        `the step stopped the game again: ${JSON.stringify(landed)}`,
      );
      assert.equal(
        get(landed, 'stack', 0, 'line'),
        31,
        `and its answer is the line it landed on: ${JSON.stringify(landed)}`,
      );

      const early = await handleDAPTool(client, 'dap_step_over', {});
      const ahead = JSON.parse(textOf({ jsonrpc: '2.0', result: early }) ?? '{}') as unknown;
      assert.equal(
        get(ahead, 'stack', 0, 'line'),
        32,
        `a stop told ahead of the step's answer is the step's: ${JSON.stringify(ahead)}`,
      );

      const into = await handleDAPTool(client, 'dap_step_into', {});
      const running = JSON.parse(textOf({ jsonrpc: '2.0', result: into }) ?? '{}') as unknown;
      assert.equal(
        get(running, 'heldAgain'),
        false,
        `a step with no stop after it: ${JSON.stringify(running)}`,
      );
      assert.equal(get(running, 'stack'), undefined, 'answers no stack, which would be the one from before');
      assert.match(String(get(running, 'note')), /had not stopped again 1s after the step/);
    } finally {
      await client.abandon();
    }
  });
}

export async function testTheAdaptersConsoleSaysWhatItNoLongerHolds(): Promise<void> {
  let peer: Socket | null = null;
  const print = (lines: readonly string[]): void => {
    peer?.write(
      frameJsonRpc({
        seq: 1,
        type: 'event',
        event: 'output',
        body: { category: 'stdout', output: lines.join('\n') },
      }),
    );
  };
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: 2,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };
  const read = async (client: GodotDAPClient): Promise<unknown> =>
    JSON.parse(
      textOf({ jsonrpc: '2.0', result: await handleDAPTool(client, 'dap_get_output', {}) }) ?? '{}',
    ) as unknown;

  await withFramedPeer(
    respond,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      try {
        await client.initialize();
        const quiet = await read(client);
        assert.equal(
          get(quiet, 'notShown'),
          undefined,
          `nothing printed is nothing missing: ${JSON.stringify(quiet)}`,
        );

        print(Array.from({ length: 1005 }, (_, index) => `line ${index}`));
        assert.ok(await cameTrue(() => client.getOutput().length === 1000), 'the lines should arrive');
        const full = await read(client);
        assert.equal(get(full, 'lines'), 1000);
        assert.equal(get(full, 'output', 0), 'line 5', 'the buffer holds the newest lines');
        assert.equal(
          get(full, 'notShown'),
          5,
          `and counts the ones it dropped: ${String(get(full, 'note'))}`,
        );
        assert.match(String(get(full, 'note')), /5 fell out of this buffer, which keeps the last 1000\./);

        client.getOutput(true);
        print(['after']);
        assert.ok(await cameTrue(() => client.getOutput().length === 1), 'the next line should arrive');
        const drained = await read(client);
        assert.deepEqual(get(drained, 'output'), ['after']);
        assert.equal(get(drained, 'notShown'), 1005, `a drain is counted too: ${JSON.stringify(drained)}`);
        assert.match(String(get(drained, 'note')), /1000 were moved into the run's log by an earlier read/);
      } finally {
        await client.abandon();
      }
    },
    (socket) => {
      peer = socket;
    },
  );
}
