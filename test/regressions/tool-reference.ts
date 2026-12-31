import assert from 'node:assert/strict';
import { HEADLESS_OPERATIONS, HEADLESS_TOOLS } from '../../src/headless-operations.js';
import { serverInstructions } from '../../src/server-instructions.js';
import { skillFiles } from '../../src/skill.js';
import {
  argumentsOf,
  callsWithoutProjectPath,
  opTakes,
  projectPathSentence,
  THE_GAME_PICKED_IN_SHORT,
  TOOL_SPECS,
  theGamePicked,
  toolSpec,
} from '../../src/tool-definitions.js';
import {
  argumentShape,
  headlessSection,
  namedType,
  renderToolsMarkdown,
  toolSection,
} from '../../src/tool-reference.js';
import { text } from '../support/json.js';

export function testTheProjectPathSentenceNamesEveryCallThatTakesNone(): void {
  const without = callsWithoutProjectPath();
  assert.ok(
    without.includes('editor_status'),
    `the one that started this is in the list: ${without.join(', ')}`,
  );
  assert.ok(
    without.includes('editor_launch restart'),
    `and the ops of a tool that takes one elsewhere: ${without.join(', ')}`,
  );
  assert.ok(
    !without.includes('editor_run stop') && !without.includes('editor_run wait'),
    `and not the stop or the wait, which take one: ${without.join(', ')}`,
  );
  assert.ok(!without.includes('editor_output'), `nor editor_output: ${without.join(', ')}`);
  assertTheCallsWithoutProjectPathAreWalkedFromEveryOp(without);
  assertEveryCallWithoutProjectPathRefusesIt(without);
  assertTheGeneratedClauseIsCarriedUnaltered(without);
  assertTheGamePickIsCarriedUnaltered();
}

function assertTheCallsWithoutProjectPathAreWalkedFromEveryOp(without: readonly string[]): void {
  const walked = callsWalkedWithoutProjectPath();
  assert.deepEqual(
    without,
    [...new Set(walked)].toSorted(),
    'the sentence names exactly the calls whose op takes none',
  );
}

function callsWalkedWithoutProjectPath(): string[] {
  return TOOL_SPECS.flatMap((spec) => callsOfAToolWithoutProjectPath(spec));
}

function callsOfAToolWithoutProjectPath(spec: (typeof TOOL_SPECS)[number]): string[] {
  const walked: string[] = [];
  const ops = Object.keys(spec.operations ?? {});
  if (ops.length === 0) {
    if (!argumentsOf(spec, '').includes('projectPath')) walked.push(spec.name);
    return walked;
  }
  for (const op of ops) {
    if (!argumentsOf(spec, op).includes('projectPath')) {
      walked.push(Object.hasOwn(spec.parameters, 'projectPath') ? `${spec.name} ${op}` : spec.name);
    }
  }
  return walked;
}

function assertEveryCallWithoutProjectPathRefusesIt(without: readonly string[]): void {
  for (const call of without) {
    const [name, op] = call.split(' ');
    const spec = toolSpec(name ?? '');
    assert.ok(spec, `${name} should be a tool`);
    if (op === undefined) {
      assert.equal(
        Object.hasOwn(spec.parameters, 'projectPath'),
        false,
        `${name} is listed as taking no projectPath and declares one`,
      );
    } else {
      assert.equal(
        opTakes(spec, op, 'projectPath'),
        false,
        `${call} is listed as taking no projectPath and its op reads one`,
      );
    }
  }
}

function assertTheGeneratedClauseIsCarriedUnaltered(without: readonly string[]): void {
  const shared = projectPathSentence();
  for (const [what, content] of [
    ['the tool reference', renderToolsMarkdown()],
    ['the skill', skillFiles('0.0.0').get('SKILL.md') ?? ''],
  ] as const) {
    const sentence = content.split('\n').find((line) => line.includes('Every call takes'));
    assert.ok(sentence, `${what} should still open by saying which calls need a projectPath`);
    assert.ok(sentence.includes(shared), `${what} should carry the generated clause unaltered: ${sentence}`);
    for (const name of without) {
      assert.ok(
        sentence.includes(`\`${name}\``),
        `${what} should name ${name} as a code span among the calls that take none: ${sentence}`,
      );
    }
  }
  assert.match(shared, /which take none$/, 'four of them read as plural');
  assert.equal(
    projectPathSentence([]),
    "Every call takes `projectPath`, the project folder's absolute path",
    'with nothing to except, the sentence is the rule on its own',
  );
  assert.match(
    projectPathSentence(['editor_status']),
    /except `editor_status`, which takes none$/,
    'and one of them reads as one',
  );
}

function assertTheGamePickIsCarriedUnaltered(): void {
  const picked = theGamePicked();
  assert.ok(
    renderToolsMarkdown().includes(picked),
    'the tool reference carries the generated pick unaltered',
  );
  assert.ok((skillFiles('0.0.0').get('SKILL.md') ?? '').includes(picked), 'and so does the skill');
  assert.ok(
    serverInstructions().includes(THE_GAME_PICKED_IN_SHORT),
    `the instructions state the pick: ${serverInstructions()}`,
  );
  const picking = TOOL_SPECS.filter((spec) => spec.name.startsWith('runtime_')).map((spec) => spec.name);
  assert.equal(picking.length, 5, `the running-game tools are found: ${picking.join(', ')}`);
  for (const name of picking) {
    const schema = text(toolSpec(name)?.parameters['projectPath']?.['description']);
    assert.equal(schema, 'Game by project folder.', `${name} projectPath`);
  }
  for (const step of ['this server started or plays', 'the only game running']) {
    assert.ok(THE_GAME_PICKED_IN_SHORT.includes(step), `the short pick names ${step}`);
  }
}

export function testEveryArgumentInTheReferenceIsDescribed(): void {
  const undescribed: string[] = [];
  for (const tool of TOOL_SPECS) {
    for (const [name, schema] of Object.entries(tool.parameters)) {
      if (typeof schema['description'] !== 'string' || schema['description'].trim() === '') {
        undescribed.push(`${tool.name}.${name}`);
      }
    }
  }
  assert.deepEqual(undescribed, [], 'every argument should say what it is for');

  const markdown = renderToolsMarkdown();
  const dangling = markdown.split('\n').filter((line) => /^- `[^`]+` \([^)]+\):\s*$/.test(line));
  assert.deepEqual(dangling, [], 'and no argument line should end on a colon with nothing after it');
  const described = markdown.split('\n').filter((line) => /^- `[^`]+` \([^)]+\): \S/.test(line));
  assert.ok(
    described.length > 100,
    `the reference should be full of described arguments: ${described.length}`,
  );
}

export function testTheHeadlessListNamesEveryHeadlessTool(): void {
  const listed = headlessSection()
    .map((line) => /^- `([a-z_]+)`/.exec(line)?.[1])
    .filter((name) => name !== undefined);
  assert.ok(
    listed.includes('project_dependencies'),
    `project_dependencies, which runs only a headless engine, is listed: ${listed.join(', ')}`,
  );
  for (const tool of [...Object.keys(HEADLESS_OPERATIONS), ...Object.keys(HEADLESS_TOOLS)]) {
    assert.ok(listed.includes(tool), `${tool} answers headless and should be listed: ${listed.join(', ')}`);
  }
  assert.equal(new Set(listed).size, listed.length, `each tool is listed once: ${listed.join(', ')}`);
}

export function testAToolSectionSaysWhatItChangesAndEachOpLineSaysWhatItTakes(): void {
  const lines = renderToolsMarkdown().split('\n');
  const section = (name: string): string[] => {
    const at = lines.indexOf(`## ${name}`);
    assert.ok(at >= 0, `${name} has a section`);
    const end = lines.findIndex((line, index) => index > at && line.startsWith('## '));
    return lines.slice(at, end === -1 ? undefined : end);
  };
  const classes = toolSpec('editor_classes');
  const exported = toolSpec('project_export');
  assert.ok(classes?.operations !== undefined && exported?.operations !== undefined);
  assert.equal(section('editor_classes')[4], 'Changes nothing.');
  const destructive = Object.entries(exported.operations)
    .filter(([, op]) => op.effect === 'destructive')
    .map(([name]) => `\`${name}\``);
  assert.deepEqual(destructive, ['`run`', '`deploy`', '`set_preset`', '`remove_preset`']);
  assert.equal(
    section('project_export')[4],
    'Can overwrite, remove or end what is there, through every op but `list`, `device_log` and `add_preset`.',
    'the ops that spare what is there are named when they are the fewer',
  );
  assert.equal(
    section('scene_signal')[4],
    'Can overwrite, remove or end what is there, through `disconnect`.',
    'and the destructive ones when they are',
  );
  assert.equal(section('project_export')[6], 'Every op needs `projectPath`, and takes `preset`.');
  const query = classes.operations['query'];
  assert.equal(classes.defaultOperation, 'query');
  assert.ok(query !== undefined);
  assert.equal(
    section('editor_classes').find((line) => line.startsWith('- `query`')),
    `- \`query\` (default, takes \`filter\`, \`category\` and \`instantiableOnly\`): ${query.summary}.`,
    'the op line has the tool list form, with projectPath said once for the tool',
  );
  assert.equal(
    exported.operations['remove_preset']?.summary,
    '',
    'remove_preset says nothing its name does not',
  );
  assert.equal(
    section('project_export').find((line) => line.startsWith('- `remove_preset`')),
    '- `remove_preset` (needs `preset`).',
    'an op that is not the default has no mark and takes nothing past what every op takes, and no gloss when it has none',
  );
  assert.ok(
    section('scene_node').every((line) => !line.startsWith('- `') || !line.includes('needs `scenePath`')),
    'an argument every op needs is said once, not on each op line',
  );
  assert.ok(
    section('scene_node').includes('Every op needs `projectPath`. Every op but `run` needs `scenePath`.'),
  );
  for (const [op, needs, takes] of [
    ['signal', '`nodePath` and `signal`, or `watch`', '`timeoutMs`'],
    ['until', '`nodePath`, or `says`', '`property`, `value`, `compare`, `includeHidden` and `timeoutMs`'],
  ]) {
    assert.ok(
      section('runtime_wait').some((line) =>
        line.startsWith(`- \`${op}\` (needs ${needs}, takes ${takes}): `),
      ),
      `runtime_wait ${op} says what it needs: ${section('runtime_wait').join('\n')}`,
    );
  }

  const answerAt = section('scene_node').indexOf('### scene_node answer');
  assert.ok(answerAt > section('scene_node').indexOf('Arguments:'), 'the answer follows the arguments');
  const markdown = lines.join('\n');
  for (const gone of ['The answer:', '`op: ', ' Needs: ', ' Takes: ', ') applies.']) {
    assert.ok(!markdown.includes(gone), `the reference no longer prints ${gone}`);
  }

  const single = toolSection({
    name: 'only_tool',
    title: 'One op',
    description: 'One op.',
    answer: '',
    parameters: { projectPath: { type: 'string' }, size: { type: 'number' } },
    requires: ['projectPath'],
    operations: { only: { effect: 'read', summary: 'read it', requires: ['size'] } },
  });
  assert.ok(single.includes('Its op needs `projectPath` and `size`.'), single.join('\n'));
  assert.ok(single.includes('- `only`: read it.'), single.join('\n'));
  assert.ok(!single.some((line) => line.startsWith('### ')), 'an empty answer gets no heading');
  assert.ok(!section('editor_launch').some((line) => line.startsWith('Every op ')));
}

export function testTheReferencePrintsEveryShapeOfType(): void {
  assert.equal(namedType('string'), 'string', 'a plain type is itself');
  assert.equal(namedType(['string', 'number']), 'string or number', 'a union reads as one');
  assert.equal(namedType(undefined), 'any', 'and an argument with no declared type takes any value');
  assert.equal(namedType({ oneOf: [] }), 'any', 'as does a shape this does not read');
  assert.equal(namedType(['string', 7]), 'any', 'a list that is not all names is not a union');
  assert.equal(argumentShape({ type: 'array', items: { type: 'string' } }), 'array of strings');
  assert.equal(
    argumentShape({ type: ['string', 'array'], items: { type: 'string' } }),
    'string or array of strings',
  );
  assert.equal(
    argumentShape({ type: 'array' }),
    'array',
    'an array of any values says no more than it knows',
  );
  assert.equal(argumentShape({ type: 'integer' }), 'integer');
  assert.equal(
    argumentShape({ type: 'string', enum: ['node', 'physics2d'] }),
    'one of node, physics2d',
    'a string with a fixed set names every value',
  );
  assert.equal(argumentShape({ type: 'string', enum: [] }), 'string', 'an empty set is a plain string');
  const classes = renderToolsMarkdown()
    .split('\n')
    .filter((line) => line.startsWith('- `category` (one of '));
  assert.ok(
    classes.some((line) => line.includes('physics2d')),
    'and the rendered reference lists the values of editor_classes category',
  );
  assert.equal(argumentShape({}), 'any');

  const markdown = renderToolsMarkdown();
  for (const name of ['keycode', 'button']) {
    const line = markdown.split('\n').find((entry) => entry.startsWith(`- \`${name}\` `));
    assert.ok(line, `${name} should be in the reference`);
    assert.match(line, /\(string or number\)/, `${name} should print both types it takes: ${line}`);
  }
  const anyLines = markdown.split('\n').filter((line) => line.includes('` (any):'));
  assert.equal(anyLines.length, 3, `three arguments take any value: ${anyLines.join(' | ')}`);
}
